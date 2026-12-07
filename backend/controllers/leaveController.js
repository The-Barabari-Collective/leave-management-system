const Leave = require("../models/Leave");
const User = require("../models/User");
const emailService = require("../services/emailService");
const { sendLeaveEmail, sendApprovalEmail } = emailService;
const { parseDateUTC, calculateWorkingDays, isNationalHolidayUTC, formatDateIST, getISTDateString, isPastDate } = require("../utils/dateUtils");
const { getNotificationRecipients, getFinanceEmails } = require("../utils/recipientUtils");
const { checkEmailCooldown } = require("../utils/cooldownUtils");
const { buildLeaveDateFilter, getAvailableLeaveYears } = require("../utils/leaveFilterUtils");
const { isRegularEmployee } = require("../utils/leavePermissions");
const {
  getCurrentISTYear,
  getLeaveBalanceForYear,
  ensureUserYearBalanceExists,
  checkAndResetAnnualLeave,
  getYearMapRecord,
  setYearMapRecord,
  buildAtomicBalanceDelta
} = require("../utils/leaveResetUtils");
const { TOTAL_PAID_LEAVES } = require("../constants/leaveConstants");

// Active in-flight leave applications lock to prevent concurrent double-submissions
const activeUserApplyLocks = new Set();

const canLeadManageLeave = (caller, leave) =>
  Boolean(caller.isVerticalLead && caller.vertical && caller.vertical === leave.vertical &&
    isRegularEmployee(leave.user));

// 1. APPLY LEAVE (Notifies Vertical Lead, Teammates & Admins)
exports.applyLeave = async (req, res) => {
  const user = req.user;
  const userIdStr = user?._id ? user._id.toString() : null;

  if (userIdStr && activeUserApplyLocks.has(userIdStr)) {
    return res.status(429).json({
      message: "A leave application is already being processed for your account. Please wait a moment."
    });
  }
  if (userIdStr) activeUserApplyLocks.add(userIdStr);

  try {
    const { type, fromDate, toDate, reason, isPastLeave = false } = req.body;

    if (!type || !fromDate || !toDate) {
      return res.status(400).json({ message: "Leave type, from date, and to date are required." });
    }

    const validTypes = ["casual", "sick", "flexible", "national", "extra"];
    if (!validTypes.includes(type)) {
      return res.status(400).json({
        message: `Invalid leave type '${type}'. Allowed types: ${validTypes.join(", ")}`
      });
    }

    // Ensure active user annual balance is up to date
    await checkAndResetAnnualLeave(user);

    if (!user.vertical) {
      return res.status(400).json({
        message: "Your profile has no assigned vertical. Please contact your Admin to assign a vertical."
      });
    }

    const queryFromDate = new Date(`${fromDate}T00:00:00.000Z`);
    const queryToDate = new Date(`${toDate}T23:59:59.999Z`);

    if (isNaN(queryFromDate.getTime()) || isNaN(queryToDate.getTime())) {
      return res.status(400).json({ message: "Invalid date format provided." });
    }

    if (queryToDate < queryFromDate) {
      return res.status(400).json({ message: "'To Date' cannot be earlier than 'From Date'." });
    }

    const fromYear = queryFromDate.getUTCFullYear();
    const toYear = queryToDate.getUTCFullYear();

    // Cross-year separation constraint: requests cannot span across calendar years
    if (fromYear !== toYear) {
      return res.status(400).json({
        message: `Leaves cannot span across two different calendar years (${fromYear} and ${toYear}). Please submit two separate requests: one for ${fromYear} and one for ${toYear}.`
      });
    }

    const targetYear = fromYear;
    const currentISTYear = getCurrentISTYear();

    if (targetYear > currentISTYear + 1) {
      return res.status(400).json({
        message: `Leaves can only be booked for the current year (${currentISTYear}) or up to one year in advance (${currentISTYear + 1}).`
      });
    }

    // Determine today's date in YYYY-MM-DD according to Indian Standard Time (Asia/Kolkata)
    const todayStr = getISTDateString();

    if (isPastLeave) {
      // Past leaves must be strictly before today (yesterday or earlier)
      if (toDate >= todayStr) {
        return res.status(400).json({
          message: "Past leave dates must be strictly before today. To apply for today or upcoming dates, please use 'Future Leave Request'."
        });
      }
      const minPastDate = `${currentISTYear}-01-01`;
      if (fromDate < minPastDate) {
        return res.status(400).json({
          message: `Past leaves can only be reported for the current calendar year (${currentISTYear}).`
        });
      }
    } else {
      // Future/regular leaves cannot start in the past
      if (fromDate < todayStr) {
        return res.status(400).json({
          message: "'From Date' cannot be in the past for regular leave requests. Use 'Report Past Leave' instead."
        });
      }
    }

    const startUTC = parseDateUTC(fromDate);
    const endUTC = parseDateUTC(toDate);

    if (startUTC.getUTCDay() === 0 || isNationalHolidayUTC(startUTC)) {
      return res.status(400).json({
        message: "'From Date' cannot be a Sunday or a National Holiday."
      });
    }

    if (endUTC.getUTCDay() === 0 || isNationalHolidayUTC(endUTC)) {
      return res.status(400).json({
        message: "'To Date' cannot be a Sunday or a National Holiday."
      });
    }

    // Calculate total days excluding Sundays and National Holidays (deterministic UTC date operations)
    const days = calculateWorkingDays(fromDate, toDate, true, true);
    if (days <= 0) {
      return res.status(400).json({ message: "No working days selected (Sundays and National Holidays excluded)." });
    }

    // Check for duplicate / overlapping leave requests (pending or approved)
    const overlappingLeave = await Leave.findOne({
      user: user._id,
      status: { $in: ["pending", "approved"] },
      fromDate: { $lte: queryToDate },
      toDate: { $gte: queryFromDate }
    });

    if (overlappingLeave) {
      const existingFrom = formatDateIST(overlappingLeave.fromDate);
      const existingTo = formatDateIST(overlappingLeave.toDate);
      const statusLabel = overlappingLeave.status.toUpperCase();

      return res.status(400).json({
        message: `You already have an active (${statusLabel}) leave record from ${existingFrom} to ${existingTo} overlapping with these dates.`
      });
    }

    // Ensure target year balance record is initialized for the employee
    await ensureUserYearBalanceExists(user._id, targetYear);
    const freshUser = await User.findById(user._id);
    const yearBalances = getLeaveBalanceForYear(freshUser, targetYear);
    // Issue 2.3: Strictly derive isExtraType on the server; client cannot spoof extra leaves
    const isExtraType = type === "extra";

    const typeBalance = yearBalances[type] || { total: 0, taken: 0 };
    const totalQuota = typeBalance.total || 0;
    const takenCount = typeBalance.taken || 0;
    const rawRemaining = Math.max(0, totalQuota - takenCount);

    const yearStart = new Date(Date.UTC(targetYear, 0, 1, 0, 0, 0));
    const yearEnd = new Date(Date.UTC(targetYear, 11, 31, 23, 59, 59, 999));
    let pendingDays = 0;

    if (isExtraType) {
      // 1. Extra Leave validation: employee must have exhausted all 26 paid leaves (including pending paid leaves)
      const totalPaidTaken =
        (yearBalances.casual?.taken || 0) +
        (yearBalances.sick?.taken || 0) +
        (yearBalances.flexible?.taken || 0);

      const pendingPaidLeaves = await Leave.find({
        user: user._id,
        type: { $in: ["casual", "sick", "flexible"] },
        status: "pending",
        fromDate: { $gte: yearStart, $lte: yearEnd }
      });
      const totalPendingPaid = pendingPaidLeaves.reduce((sum, l) => sum + (l.days || 0), 0);
      const totalCommittedPaid = totalPaidTaken + totalPendingPaid;

      if (totalCommittedPaid < TOTAL_PAID_LEAVES) {
        const remainingPaid = Math.max(0, TOTAL_PAID_LEAVES - totalCommittedPaid);
        return res.status(400).json({
          message: `Extra Leave can only be applied after exhausting all ${TOTAL_PAID_LEAVES} annual paid leaves. You still have ${remainingPaid} paid leave(s) available for ${targetYear}.`
        });
      }
    } else {
      // 1. First check: Does the employee have enough quota left in this category for targetYear?
      if (days > rawRemaining) {
        return res.status(400).json({
          message: `You don't have enough leaves left to take for year ${targetYear}. Required: ${days}, Remaining: ${rawRemaining}`
        });
      }

      // 2. Second check: Account for active pending leave requests for targetYear
      const pendingLeaves = await Leave.find({
        user: user._id,
        type,
        status: "pending",
        fromDate: { $gte: yearStart, $lte: yearEnd }
      });
      pendingDays = pendingLeaves.reduce((sum, l) => sum + (l.days || 0), 0);
      const effectiveAvailable = rawRemaining - pendingDays;

      if (days > effectiveAvailable) {
        return res.status(400).json({
          message: `You have ${rawRemaining} remaining ${type} leave(s) for ${targetYear}, but ${pendingDays} day(s) are currently pending approval. Please cancel your pending leave request(s) to apply for this leave.`,
          hasPendingConflict: true,
          pendingDays,
          rawRemaining,
          effectiveAvailable,
          targetYear
        });
      }
    }

    // Fetch Vertical Lead, teammates, admins, and finance (if extra leave)
    const { recipients, verticalLeadEmails, adminEmails, founderEmails } = await getNotificationRecipients(user, {
      isExtraLeave: isExtraType
    });

    let leave;
    let pastLeaveDeducted = false;
    try {
      // For past leaves, immediately and atomically deduct balance with conditional check to prevent race condition overdrafts
      if (isPastLeave) {
        const { update: incUpdate } = buildAtomicBalanceDelta({
          targetYear,
          activeUserYear: freshUser.leaveYear,
          type,
          isExtra: isExtraType,
          daysDelta: days
        });

        let updatedUser;
        if (isExtraType) {
          // Extra leaves have no quota limit
          updatedUser = await User.findByIdAndUpdate(
            user._id,
            { $inc: incUpdate },
            { new: true }
          );
        } else {
          // Re-query pending leaves to ensure up-to-the-millisecond reserve accuracy for atomic deduction
          const latestPending = await Leave.find({
            user: user._id,
            type,
            status: "pending",
            fromDate: { $gte: yearStart, $lte: yearEnd }
          });
          const currentPendingDays = latestPending.reduce((sum, l) => sum + (l.days || 0), 0);

          updatedUser = await User.findOneAndUpdate(
            {
              _id: user._id,
              [`yearlyLeaveBalances.${String(targetYear)}.${type}.taken`]: { 
                $lte: totalQuota - currentPendingDays - days 
              }
            },
            { $inc: incUpdate },
            { new: true }
          );

          if (!updatedUser) {
            const recheckedUser = await User.findById(user._id);
            const recheckBal = getLeaveBalanceForYear(recheckedUser, targetYear);
            const currentTaken = recheckBal[type]?.taken || 0;
            const currentTotal = recheckBal[type]?.total || 0;
            const currentRemaining = Math.max(0, currentTotal - currentTaken);
            const freshEffective = Math.max(0, currentRemaining - currentPendingDays);
            return res.status(400).json({
              message: `Cannot record past leave: Insufficient balance for ${targetYear}. Required: ${days}, Effective Available: ${freshEffective} (${currentPendingDays} day(s) currently pending approval).`,
              hasPendingConflict: currentPendingDays > 0,
              pendingDays: currentPendingDays,
              rawRemaining: currentRemaining,
              effectiveAvailable: freshEffective,
              targetYear
            });
          }
        }
        pastLeaveDeducted = true;
      }

      // Issue 2.2: Re-verify overlap right before creation to catch any edge-case simultaneous submissions
      const raceOverlapCheck = await Leave.findOne({
        user: user._id,
        status: { $in: ["pending", "approved"] },
        fromDate: { $lte: queryToDate },
        toDate: { $gte: queryFromDate }
      });
      if (raceOverlapCheck) {
        if (isPastLeave && pastLeaveDeducted) {
          try {
            const { update: decUpdate } = buildAtomicBalanceDelta({
              targetYear,
              activeUserYear: freshUser.leaveYear,
              type,
              isExtra: isExtraType,
              daysDelta: -days
            });
            await User.findByIdAndUpdate(user._id, { $inc: decUpdate });
          } catch (rbErr) {
            console.error("Failed to rollback balance on overlap conflict:", rbErr);
          }
        }
        return res.status(400).json({
          message: "A conflicting leave request was just created for overlapping dates."
        });
      }

      // C. Create Leave record (auto-approved for past leave, pending for regular leave)
      leave = await Leave.create({
        user: user._id,
        vertical: user.vertical,
        type: isExtraType ? "extra" : type,
        fromDate: queryFromDate,
        toDate: new Date(`${toDate}T00:00:00.000Z`),
        days,
        reason,
        isPastLeave: Boolean(isPastLeave),
        isExtraLeave: isExtraType,
        status: isPastLeave ? "approved" : "pending",
        emailStatus: "pending",
        emailAttempts: 0
      });

      // D. Send Email
      let emailResult;
      try {
        emailResult = await sendLeaveEmail({
          leave,
          employee: user,
          recipients,
          verticalLeadEmails,
          adminEmails,
          founderEmails
        });
      } catch (emailErr) {
        console.error("sendLeaveEmail threw an unhandled error:", emailErr);
        emailResult = { success: false, error: emailErr.message };
      }

      if (emailResult && emailResult.success) {
        leave.emailStatus = "sent";
        leave.emailAttempts = 1;
        leave.lastEmailAttemptAt = new Date();
        leave.emailError = "";
        await leave.save();
      } else {
        leave.emailStatus = "failed";
        leave.emailAttempts = 1;
        leave.lastEmailAttemptAt = new Date();
        leave.emailError = emailResult?.error || "Email service failed to deliver message.";
        await leave.save();
      }

      res.status(201).json({
        message: isPastLeave ? "Past leave recorded successfully" : "Leave applied successfully",
        leave,
        emailSent: leave.emailStatus === "sent"
      });
    } catch (innerErr) {
      console.error("Error during leave creation or email processing:", innerErr);

      // Roll back atomic balance deduction if leave creation failed for past leave
      if (isPastLeave && pastLeaveDeducted && (!leave || !leave._id)) {
        try {
          const { update: decUpdate } = buildAtomicBalanceDelta({
            targetYear,
            activeUserYear: freshUser.leaveYear,
            type,
            isExtra: isExtraType,
            daysDelta: -days
          });
          await User.findByIdAndUpdate(user._id, { $inc: decUpdate });
        } catch (rollbackErr) {
          console.error("Failed to roll back user balance after leave creation error:", rollbackErr);
        }
      }

      if (leave && leave._id && leave.emailStatus === "pending") {
        try {
          leave.emailStatus = "failed";
          leave.emailAttempts = 1;
          leave.lastEmailAttemptAt = new Date();
          leave.emailError = innerErr.message || "Email dispatch failed during leave processing.";
          await leave.save();
        } catch (saveErr) {
          console.error("Failed to mark leave emailStatus as failed on error:", saveErr);
        }
      }
      throw innerErr;
    }
  } catch (error) {
    console.error("Error applying leave:", error);
    res.status(500).json({ message: error.message });
  } finally {
    if (userIdStr) {
      activeUserApplyLocks.delete(userIdStr);
    }
  }
};

// 2. GET MY LEAVES (Supports server-side pagination with Load More & Filtering by Year, Month, Status)
exports.getMyleaves = async (req, res) => {
  try {
    const baseFilter = { user: req.user._id };
    const { status, year, month } = req.query;

    const filter = buildLeaveDateFilter({ year, month, status, baseFilter });

    const isPaginated = req.query.page !== undefined || req.query.limit !== undefined;
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 10));
    const skip = (page - 1) * limit;

    const query = Leave.find(filter).sort({ createdAt: -1 });
    if (isPaginated) {
      query.skip(skip).limit(limit);
    }

    const [availableYears, total, pendingCount, leaves] = await Promise.all([
      getAvailableLeaveYears(baseFilter),
      Leave.countDocuments(filter),
      Leave.countDocuments({ ...baseFilter, status: "pending" }),
      query.exec()
    ]);

    const formattedLeaves = leaves.map((leave) => {
      const from = new Date(leave.fromDate);
      const to = new Date(leave.toDate);

      // Handle legacy leaves: if emailStatus field is absent, treat as already 'sent'
      const isLegacy = !leave.emailStatus;
      let computedEmailStatus = isLegacy ? "sent" : leave.emailStatus;
      let computedEmailError = leave.emailError || "";

      // Detect orphaned/crashed pending leaves: if pending for > 60s, treat as failed so employee can retry
      if (computedEmailStatus === "pending") {
        const leaveCreatedAt = leave.createdAt 
          ? new Date(leave.createdAt).getTime() 
          : (leave._id && leave._id.getTimestamp ? leave._id.getTimestamp().getTime() : Date.now());
        const ageMs = Date.now() - leaveCreatedAt;
        if (ageMs > 60000) {
          computedEmailStatus = "failed";
          computedEmailError = computedEmailError || "Email dispatch was interrupted (server restarted or timed out). Click retry to resend.";
        }
      }

      return {
        _id: leave._id,
        type: leave.type,
        days: leave.days,
        reason: leave.reason,
        month: from.toLocaleString("default", { month: "short", timeZone: "Asia/Kolkata" }),
        from: from.toLocaleDateString("en-GB", { timeZone: "Asia/Kolkata" }),
        to: to.toLocaleDateString("en-GB", { timeZone: "Asia/Kolkata" }),
        fromDate: leave.fromDate,
        toDate: leave.toDate,
        status: leave.status || "pending",
        rejectionReason: leave.rejectionReason || "",
        isPastLeave: Boolean(leave.isPastLeave),
        createdAt: leave.createdAt,
        cancelledAt: leave.cancelledAt || null,
        emailStatus: computedEmailStatus,
        emailAttempts: leave.emailAttempts || 0,
        emailError: computedEmailError,
        lastEmailAttemptAt: leave.lastEmailAttemptAt || null,
        decisionEmailStatus: leave.decisionEmailStatus || "none",
        decisionEmailError: leave.decisionEmailError || "",
        cancellationEmailStatus: leave.cancellationEmailStatus || "none",
        cancellationEmailError: leave.cancellationEmailError || "",
        cancellationEmailAttempts: leave.cancellationEmailAttempts || 0,
        lastCancellationEmailAttemptAt: leave.lastCancellationEmailAttemptAt || null
      };
    });

    if (isPaginated) {
      return res.json({
        leaves: formattedLeaves,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit) || 1,
          hasMore: page * limit < total
        },
        availableYears,
        pendingCount
      });
    }

    res.json(formattedLeaves);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// 3. UPDATE LEAVE STATUS (Approve / Reject)
exports.updateLeaveStatus = async (req, res) => {
  try {
    const { status, rejectionReason } = req.body;
    const currentCaller = req.user;

    // Validate status parameter
    if (!status || !["approved", "rejected"].includes(status)) {
      return res.status(400).json({ message: "Invalid status. Allowed values: 'approved' or 'rejected'." });
    }

    if (status === "rejected" && (!rejectionReason || !rejectionReason.trim())) {
      return res.status(400).json({ message: "Rejection reason is required when rejecting a leave." });
    }

    const leave = await Leave.findById(req.params.id).populate("user");
    if (!leave) {
      return res.status(404).json({ message: "Leave record not found" });
    }

    // Early guard: Check if leave is already in target status (prevents duplicate execution & emails)
    if (leave.status === status) {
      return res.status(400).json({
        message: `This leave request is already ${status}.`
      });
    }

    // Past leaves cannot be modified or revoked as they have already been taken
    if (leave.isPastLeave) {
      return res.status(400).json({
        message: "Status of a past leave cannot be changed or revoked because the leave has already been taken."
      });
    }

    // Cancelled leaves cannot be modified
    if (leave.status === "cancelled") {
      return res.status(400).json({
        message: "Status of a cancelled leave request cannot be updated."
      });
    }

    // Founders and Admins share top-level administrative authority
    const isPrivilegedAdmin = currentCaller.role === "admin" || currentCaller.role === "founder";

    // Prevent Vertical Leads from self-approving their own leave applications
    const isOwner = leave.user && leave.user._id.toString() === currentCaller._id.toString();
    if (isOwner && !isPrivilegedAdmin) {
      return res.status(403).json({
        message: "Vertical Leads cannot approve or reject their own leave requests. Admin approval is required."
      });
    }

    // Verify Authorization: Caller must be Admin/Founder OR the Vertical Lead of that team
    const isAuthorized = isPrivilegedAdmin || canLeadManageLeave(currentCaller, leave);

    if (!isAuthorized) {
      return res.status(403).json({ message: "Vertical Leads can only update requests from employees in their own vertical. Admin approval is required for lead requests." });
    }

    const previousStatus = leave.status;

    // 1. ATOMIC STATUS CLAIM:
    // Transition status first in MongoDB so only ONE concurrent request can proceed.
    // If another lead or admin approved/rejected at the same time, status will no longer match previousStatus.
    const updatedLeave = await Leave.findOneAndUpdate(
      {
        _id: leave._id,
        status: previousStatus
      },
      {
        $set: {
          status,
          rejectionReason: status === "rejected" ? rejectionReason.trim() : ""
        }
      },
      { new: true }
    ).populate("user");

    if (!updatedLeave) {
      return res.status(400).json({
        message: `This leave request is already updated or no longer in '${previousStatus}' status.`
      });
    }

    // 2. BALANCE ADJUSTMENT (Executed only after atomic status change is claimed)
    if (updatedLeave.user && updatedLeave.user._id) {
      const targetYear = new Date(updatedLeave.fromDate).getUTCFullYear();
      const yearKey = String(targetYear);
      await ensureUserYearBalanceExists(updatedLeave.user._id, targetYear);

      const freshUser = await User.findById(updatedLeave.user._id);
      const isActiveYear = !freshUser.leaveYear || freshUser.leaveYear === targetYear;
      const yearBalance = getLeaveBalanceForYear(freshUser, targetYear);
      const typeBalance = yearBalance[updatedLeave.type] || { total: 0, taken: 0 };
      const totalQuota = typeBalance.total || 0;

      const isExtraLeave = Boolean(updatedLeave.isExtraLeave || updatedLeave.type === "extra");

      // 1. Transitioning to approved from pending/rejected -> deduct balance atomically with condition
      if (previousStatus !== "approved" && status === "approved") {
        const { update: incUpdate } = buildAtomicBalanceDelta({
          targetYear,
          activeUserYear: freshUser.leaveYear,
          type: updatedLeave.type,
          isExtra: isExtraLeave,
          daysDelta: updatedLeave.days
        });

        let updatedUser;
        if (isExtraLeave) {
          updatedUser = await User.findByIdAndUpdate(
            updatedLeave.user._id,
            { $inc: incUpdate },
            { new: true }
          );
        } else {
          updatedUser = await User.findOneAndUpdate(
            {
              _id: updatedLeave.user._id,
              [`yearlyLeaveBalances.${yearKey}.${updatedLeave.type}.taken`]: { $lte: totalQuota - updatedLeave.days }
            },
            { $inc: incUpdate },
            { new: true }
          );
        }

        if (!updatedUser) {
          // Revert leave status back to previousStatus if quota is insufficient
          await Leave.findByIdAndUpdate(updatedLeave._id, {
            $set: {
              status: previousStatus,
              rejectionReason: leave.rejectionReason || ""
            }
          });

          const recheckedUser = await User.findById(updatedLeave.user._id);
          const currentBal = getLeaveBalanceForYear(recheckedUser, targetYear);
          const freshTaken = currentBal[updatedLeave.type]?.taken || 0;
          const freshTotal = currentBal[updatedLeave.type]?.total || 0;
          const freshRemaining = Math.max(0, freshTotal - freshTaken);
          return res.status(400).json({
            message: `Cannot approve: Employee only has ${freshRemaining} remaining in ${updatedLeave.type} leave for ${targetYear}, but this request requires ${updatedLeave.days} day(s).`
          });
        }
        updatedLeave.user = updatedUser;
      }
      // 2. Transitioning from approved to rejected -> refund previously deducted balance atomically
      else if (previousStatus === "approved" && status !== "approved") {
        const { update: decUpdate, targetKey } = buildAtomicBalanceDelta({
          targetYear,
          activeUserYear: freshUser.leaveYear,
          type: updatedLeave.type,
          isExtra: isExtraLeave,
          daysDelta: -updatedLeave.days
        });

        const updatedUser = await User.findByIdAndUpdate(
          updatedLeave.user._id,
          { $inc: decUpdate },
          { new: true }
        );

        if (updatedUser) {
          let needsClampingSave = false;
          if (updatedUser.leaveBalance?.[targetKey]?.taken < 0) {
            updatedUser.leaveBalance[targetKey].taken = 0;
            needsClampingSave = true;
          }
          const yearBal = getYearMapRecord(updatedUser, targetYear);
          if (yearBal && yearBal[targetKey]?.taken < 0) {
            yearBal[targetKey].taken = 0;
            setYearMapRecord(updatedUser, targetYear, yearBal);
            if (typeof updatedUser.markModified === "function") {
              updatedUser.markModified("yearlyLeaveBalances");
            }
            needsClampingSave = true;
          }
          if (needsClampingSave) {
            await updatedUser.save({ validateBeforeSave: false });
          }
          updatedLeave.user = updatedUser;
        }
      }
    }

    // 3. Dispatch status notification email (Approved or Rejected)
    let emailResult = null;
    if (updatedLeave.user && updatedLeave.user.email) {
      const isExtraLeave = Boolean(updatedLeave.isExtraLeave || updatedLeave.type === "extra");
      const financeRecipients = isExtraLeave ? getFinanceEmails() : [];

      emailResult = await sendApprovalEmail({
        employeeEmail: updatedLeave.user.email,
        employeeName: updatedLeave.user.name || "Team Member",
        status,
        leave: updatedLeave,
        rejectionReason: status === "rejected" ? rejectionReason : "",
        additionalRecipients: financeRecipients
      });
    }

    // 4. Persist decision notification email status atomically on the leave document
    const emailSent = Boolean(emailResult && emailResult.success);
    const emailError = (!emailSent && emailResult?.error) ? emailResult.error : "";
    const decisionEmailStatus = emailSent ? "sent" : (emailResult ? "failed" : "none");
    const lastDecisionEmailAttemptAt = new Date();

    await Leave.findByIdAndUpdate(updatedLeave._id, {
      $set: {
        decisionEmailStatus,
        decisionEmailError: emailError,
        lastDecisionEmailAttemptAt
      },
      $inc: { decisionEmailAttempts: 1 }
    });

    updatedLeave.decisionEmailStatus = decisionEmailStatus;
    updatedLeave.decisionEmailError = emailError;
    updatedLeave.decisionEmailAttempts = (updatedLeave.decisionEmailAttempts || 0) + 1;
    updatedLeave.lastDecisionEmailAttemptAt = lastDecisionEmailAttemptAt;

    const responseMessage = emailSent
      ? `Leave application ${status} successfully!`
      : `Leave application ${status} successfully, but employee notification email failed to send${emailError ? `: ${emailError}` : "."}`;

    res.json({
      message: responseMessage,
      leave: updatedLeave,
      emailSent,
      emailWarning: emailSent ? null : (emailError || "Notification email delivery failed")
    });
  } catch (err) {
    console.error("Error updating leave status:", err);
    res.status(500).json({ message: err.message });
  }
};

// 4. CANCEL LEAVE (Employee self-service for pending leaves, Admin override)
exports.cancelLeave = async (req, res) => {
  try {
    const currentCaller = req.user;
    const leaveId = req.params.id;

    const leave = await Leave.findById(leaveId).populate("user");
    if (!leave) {
      return res.status(404).json({ message: "Leave record not found." });
    }

    const isPrivilegedAdmin = currentCaller.role === "admin" || currentCaller.role === "founder";

    const isOwner = leave.user && leave.user._id.toString() === currentCaller._id.toString();
    const isLeadRequest = leave.user?.isVerticalLead || (isOwner && currentCaller.isVerticalLead);
    // Lead requests follow the same self-service cancellation rules as employee requests.
    const canOverrideCancellation = isPrivilegedAdmin && !isLeadRequest;
    if (!isOwner && !canOverrideCancellation) {
      return res.status(403).json({ message: "Access denied. You can only cancel your own leave requests." });
    }

    // Past leaves cannot be cancelled as they were already taken
    if (leave.isPastLeave) {
      return res.status(400).json({
        message: "Past leaves cannot be cancelled because the leave has already been taken."
      });
    }

    // Check status constraints
    if (leave.status === "cancelled") {
      return res.status(400).json({ message: "This leave request has already been cancelled." });
    }

    if (leave.status === "rejected") {
      return res.status(400).json({ message: "Cannot cancel a leave request that was already rejected." });
    }

    // Approved leaves cannot be cancelled by employee (Admin/Founder override allowed)
    if (leave.status === "approved" && !canOverrideCancellation) {
      return res.status(400).json({
        message: isLeadRequest
          ? "Approved leave requests cannot be cancelled. Please contact your Admin to request a review."
          : "Approved leaves cannot be cancelled by employees. Please contact your Admin to cancel an approved leave."
      });
    }

    const previousStatus = leave.status;
    const filter = { _id: leave._id, status: previousStatus, isPastLeave: { $ne: true } };
    if (!canOverrideCancellation) {
      if (!(leave.fromDate instanceof Date) || !Number.isFinite(leave.fromDate.getTime())) {
        return res.status(400).json({ message: "This leave request cannot be cancelled because its start date is missing or invalid." });
      }
      if (isPastDate(leave.fromDate)) {
        return res.status(400).json({ message: "Past pending leave requests cannot be cancelled." });
      }
      // Evaluate the IST cutoff again with MongoDB's clock when claiming cancellation.
      filter.$expr = {
        $and: [
          { $eq: [{ $type: "$fromDate" }, "date"] },
          { $gte: ["$fromDate", { $dateTrunc: { date: "$$NOW", unit: "day", timezone: "Asia/Kolkata" } }] }
        ]
      };
    }

    // Atomically claim cancellation in MongoDB to prevent concurrent duplicate processing
    const updatedLeave = await Leave.findOneAndUpdate(
      filter,
      {
        $set: {
          status: "cancelled",
          cancelledFromStatus: previousStatus,
          cancelledAt: new Date()
        }
      },
      { new: true }
    ).populate("user");

    if (!updatedLeave) {
      return res.status(400).json({
        message: "This leave request is no longer eligible for cancellation. Refresh to see its latest status."
      });
    }

    // If an Admin cancelled an already approved leave, refund the balance atomically with safe rollback
    if (previousStatus === "approved" && updatedLeave.user?._id) {
      const targetYear = new Date(updatedLeave.fromDate).getUTCFullYear();
      await ensureUserYearBalanceExists(updatedLeave.user._id, targetYear);

      const freshUser = await User.findById(updatedLeave.user._id);
      const isExtraLeave = Boolean(updatedLeave.isExtraLeave || updatedLeave.type === "extra");

      const { update: decUpdate, targetKey } = buildAtomicBalanceDelta({
        targetYear,
        activeUserYear: freshUser.leaveYear,
        type: updatedLeave.type,
        isExtra: isExtraLeave,
        daysDelta: -updatedLeave.days
      });

      try {
        const updatedUser = await User.findByIdAndUpdate(
          updatedLeave.user._id,
          { $inc: decUpdate },
          { new: true }
        );

        if (updatedUser) {
          let needsClampingSave = false;
          if (updatedUser.leaveBalance?.[targetKey]?.taken < 0) {
            updatedUser.leaveBalance[targetKey].taken = 0;
            needsClampingSave = true;
          }
          const yearBal = getYearMapRecord(updatedUser, targetYear);
          if (yearBal && yearBal[targetKey]?.taken < 0) {
            yearBal[targetKey].taken = 0;
            setYearMapRecord(updatedUser, targetYear, yearBal);
            if (typeof updatedUser.markModified === "function") {
              updatedUser.markModified("yearlyLeaveBalances");
            }
            needsClampingSave = true;
          }
          if (needsClampingSave) {
            await updatedUser.save({ validateBeforeSave: false });
          }
          updatedLeave.user = updatedUser;
        }
      } catch (refundErr) {
        console.error("🚨 Balance refund failed during cancellation. Rolling back cancellation status:", refundErr);
        // Rollback cancellation status if refund fails
        await Leave.findByIdAndUpdate(updatedLeave._id, {
          $set: {
            status: previousStatus,
            cancelledFromStatus: null,
            cancelledAt: null
          }
        });
        return res.status(500).json({
          message: `Failed to refund leave balance: ${refundErr.message}. The cancellation was reverted.`
        });
      }
    }

    // Dispatch cancellation email to Vertical Lead, teammates, admins, and finance (if extra leave)
    let emailResult = null;
    try {
      const isExtraLeave = Boolean(updatedLeave.isExtraLeave || updatedLeave.type === "extra");
      const { recipients, founderEmails } = await getNotificationRecipients(updatedLeave.user, {
        isExtraLeave
      });

      emailResult = await emailService.sendCancellationEmail({
        leave: updatedLeave,
        employee: updatedLeave.user,
        cancelledBy: currentCaller,
        previousStatus,
        recipients,
        founderEmails
      });
    } catch (emailErr) {
      console.error("Failed to send cancellation notification email:", emailErr);
      emailResult = { success: false, error: emailErr.message };
    }

    const emailSent = Boolean(emailResult && emailResult.success);
    const emailError = (!emailSent && emailResult?.error) ? emailResult.error : "";
    const cancellationEmailStatus = emailSent ? "sent" : (emailResult ? "failed" : "none");
    const lastCancellationEmailAttemptAt = new Date();

    await Leave.findByIdAndUpdate(updatedLeave._id, {
      $set: {
        cancellationEmailStatus,
        cancellationEmailError: emailError,
        lastCancellationEmailAttemptAt
      },
      $inc: { cancellationEmailAttempts: 1 }
    });

    updatedLeave.cancellationEmailStatus = cancellationEmailStatus;
    updatedLeave.cancellationEmailError = emailError;
    updatedLeave.cancellationEmailAttempts = (updatedLeave.cancellationEmailAttempts || 0) + 1;
    updatedLeave.lastCancellationEmailAttemptAt = lastCancellationEmailAttemptAt;

    const responseMessage = emailSent
      ? "Leave request cancelled successfully."
      : `Leave request cancelled, but notification email failed to send${emailError ? `: ${emailError}` : "."}`;

    res.json({
      message: responseMessage,
      leave: updatedLeave,
      emailSent,
      emailWarning: emailSent ? null : (emailError || "Cancellation email delivery failed")
    });
  } catch (error) {
    console.error("Error cancelling leave:", error);
    res.status(500).json({ message: error.message });
  }
};

// 5. RESEND CANCELLATION NOTIFICATION EMAIL
exports.resendCancellationEmail = async (req, res) => {
  try {
    const { id } = req.params;

    const leave = await Leave.findById(id).populate("user");
    if (!leave) {
      return res.status(404).json({ message: "Leave record not found." });
    }

    if (leave.status !== "cancelled") {
      return res.status(400).json({ message: "Only cancelled leave requests can resend cancellation emails." });
    }

    // Duplicate check: Prevent resending if cancellation email was already delivered
    if (leave.cancellationEmailStatus === "sent") {
      return res.status(400).json({
        message: "Cancellation notification email was already successfully delivered.",
        cancellationEmailStatus: "sent"
      });
    }

    // Authorization: User must be the owner, vertical lead of the same vertical, or admin/founder
    const isOwner = leave.user && leave.user._id.toString() === req.user._id.toString();
    const isPrivilegedAdmin = req.user.role === "admin" || req.user.role === "founder";
    const isLead = req.user.isVerticalLead && req.user.vertical === leave.vertical;

    if (!isOwner && !isPrivilegedAdmin && !isLead) {
      return res.status(403).json({ message: "Not authorized to resend cancellation email for this leave." });
    }

    // 5 seconds rate-limit cooldown
    const cooldown = checkEmailCooldown(leave.lastCancellationEmailAttemptAt, 5);
    if (cooldown.isRateLimited) {
      return res.status(429).json({
        message: cooldown.message,
        remainingSeconds: cooldown.remainingSeconds
      });
    }

    const isExtraLeave = Boolean(leave.isExtraLeave || leave.type === "extra");
    const { recipients, founderEmails } = await getNotificationRecipients(leave.user, {
      isExtraLeave
    });

    // Accurately determine the status this leave had prior to cancellation
    const previousStatus = leave.cancelledFromStatus || "pending";

    const emailResult = await emailService.sendCancellationEmail({
      leave,
      employee: leave.user,
      cancelledBy: req.user,
      previousStatus,
      recipients,
      founderEmails
    });

    leave.cancellationEmailAttempts = (leave.cancellationEmailAttempts || 0) + 1;
    leave.lastCancellationEmailAttemptAt = new Date();

    if (emailResult && emailResult.success) {
      leave.cancellationEmailStatus = "sent";
      leave.cancellationEmailError = "";
      await leave.save();
      return res.json({
        message: "Cancellation notification email dispatched successfully!",
        emailStatus: "sent",
        leave
      });
    } else {
      leave.cancellationEmailStatus = "failed";
      leave.cancellationEmailError = emailResult?.error || "Email service failed to deliver message.";
      await leave.save();
      return res.status(500).json({
        message: `Failed to dispatch cancellation email`,
        emailStatus: "failed",
        leave
      });
    }
  } catch (error) {
    console.error("Error resending cancellation email:", error);
    res.status(500).json({ message: error.message });
  }
};
// 6. VERTICAL LEAD DASHBOARD: Get Team Leaves & Statistics (Supports server-side filters & pagination)
exports.getTeamLeavesForLead = async (req, res) => {
  try {
    const currentLead = req.user;
    const isPrivilegedAdmin = currentLead.role === "admin" || currentLead.role === "founder";

    // Verify permission: Must be Vertical Lead, Admin, or Founder
    if (!currentLead.isVerticalLead && !isPrivilegedAdmin) {
      return res.status(403).json({ message: "Access denied. Vertical Leads and Admins only." });
    }

    // Target vertical selection: Only Admin/Founder can query other verticals; Leads are strictly locked to their own vertical
    const targetVertical = (isPrivilegedAdmin && req.query.vertical)
      ? req.query.vertical
      : currentLead.vertical;

    // 1. Fetch team members (Excluding soft-deleted members)
    const teamMembers = await User.find({
      vertical: targetVertical,
      isDeleted: { $ne: true }
    }).select("name email leaveBalance yearlyLeaveBalances leaveYear isVerticalLead jobRole");

    // Leads only manage requests from regular employees on their team.
    const excludedApplicants = isPrivilegedAdmin ? [] : await User.find({
      $or: [{ isVerticalLead: true }, { role: { $in: ["admin", "founder"] } }]
    }).select("_id");
    const baseFilter = {
      vertical: targetVertical,
      user: { $nin: [currentLead._id, ...excludedApplicants.map((applicant) => applicant._id)] }
    };

    const { status, year, month, balanceYear } = req.query;
    const filter = buildLeaveDateFilter({ year, month, status, baseFilter });

    const isPaginated = req.query.page !== undefined || req.query.limit !== undefined;
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 25));
    const skip = (page - 1) * limit;

    const query = Leave.find(filter)
      .populate("user", "name email leaveBalance vertical isVerticalLead")
      .sort({ createdAt: -1 });

    if (isPaginated) {
      query.skip(skip).limit(limit);
    }

    const currentISTYear = getCurrentISTYear();
    const targetBalanceYear = balanceYear && balanceYear !== "all"
      ? parseInt(balanceYear, 10)
      : currentISTYear;
    const validBalanceYear = !isNaN(targetBalanceYear) ? targetBalanceYear : currentISTYear;

    const formattedTeamMembers = teamMembers.map((member) => {
      const yearBal = getLeaveBalanceForYear(member, validBalanceYear);
      return {
        _id: member._id,
        name: member.name,
        email: member.email,
        isVerticalLead: member.isVerticalLead,
        jobRole: member.jobRole,
        leaveBalance: yearBal,
        selectedBalanceYear: validBalanceYear
      };
    });

    const [totalPending, totalApproved, availableYears, totalFiltered, teamLeaves] = await Promise.all([
      Leave.countDocuments({ ...baseFilter, status: "pending" }),
      Leave.countDocuments({ ...baseFilter, status: "approved" }),
      getAvailableLeaveYears(baseFilter),
      Leave.countDocuments(filter),
      query.exec()
    ]);

    const yearsSet = new Set(availableYears);
    yearsSet.add(currentISTYear);
    yearsSet.add(currentISTYear + 1);
    const sortedAvailableYears = Array.from(yearsSet).sort((a, b) => b - a);

    res.json({
      vertical: targetVertical,
      totalTeamMembers: teamMembers.length,
      teamMembers: formattedTeamMembers,
      teamLeaves,
      selectedBalanceYear: validBalanceYear,
      pagination: {
        page,
        limit,
        total: totalFiltered,
        totalPages: Math.ceil(totalFiltered / limit) || 1,
        hasNextPage: page < Math.ceil(totalFiltered / limit),
        hasPrevPage: page > 1
      },
      stats: {
        pending: totalPending,
        approved: totalApproved
      },
      availableYears: sortedAvailableYears
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// 7. RESEND LEAVE NOTIFICATION EMAIL
exports.resendLeaveEmail = async (req, res) => {
  try {
    const { id } = req.params;

    const leave = await Leave.findById(id).populate("user");

    if (!leave) {
      return res.status(404).json({ message: "Leave record not found" });
    }

    // Authorization: User must be the owner, vertical lead of the same vertical, or admin/founder
    const isOwner = leave.user && leave.user._id.toString() === req.user._id.toString();
    const isPrivilegedAdmin = req.user.role === "admin" || req.user.role === "founder";
    const isLead = req.user.isVerticalLead && req.user.vertical === leave.vertical;

    if (!isOwner && !isPrivilegedAdmin && !isLead) {
      return res.status(403).json({ message: "Not authorized to resend email for this leave" });
    }

    // Resend is available after a failed dispatch OR if the leave was left stuck in 'pending' due to a server crash/timeout (> 30s)
    const STUCK_EMAIL_THRESHOLD_MS = 60000; // 60s — matches the threshold used in getMyleaves
    const isStuckPending = leave.emailStatus === "pending" &&
      (Date.now() - new Date(leave.createdAt || (leave._id && leave._id.getTimestamp ? leave._id.getTimestamp() : Date.now())).getTime() > STUCK_EMAIL_THRESHOLD_MS);

    if (leave.emailStatus !== "failed" && !isStuckPending) {
      return res.status(400).json({
        message: "Email retry is only available for failed or timed-out email notifications.",
        emailStatus: leave.emailStatus || "pending"
      });
    }

    // 5 seconds rate-limit cooldown
    const cooldown = checkEmailCooldown(leave.lastEmailAttemptAt, 5);
    if (cooldown.isRateLimited) {
      return res.status(429).json({
        message: cooldown.message,
        remainingSeconds: cooldown.remainingSeconds
      });
    }

    // Fetch active team & admin emails (excluding soft-deleted/deactivated users)
    const employee = leave.user;
    if (!employee || employee.isDeleted) {
      return res.status(400).json({ message: "Cannot resend email: Employee account is deactivated or deleted." });
    }

    const isExtraLeave = Boolean(leave.isExtraLeave || leave.type === "extra");
    const { recipients, verticalLeadEmails, adminEmails, founderEmails } = await getNotificationRecipients(employee, {
      isExtraLeave
    });

    // Re-dispatch email
    const emailResult = await sendLeaveEmail({
      leave,
      employee,
      recipients,
      verticalLeadEmails,
      adminEmails,
      founderEmails
    });

    leave.emailAttempts = (leave.emailAttempts || 0) + 1;
    leave.lastEmailAttemptAt = new Date();

    if (emailResult && emailResult.success) {
      leave.emailStatus = "sent";
      leave.emailError = "";
      await leave.save();
      return res.json({
        message: "Notification email dispatched successfully!",
        emailStatus: "sent",
        leave
      });
    } else {
      leave.emailStatus = "failed";
      leave.emailError = emailResult?.error || "Failed to dispatch email via Resend";
      await leave.save();
      return res.status(502).json({
        message: "Email dispatch failed. Please retry after cooldown.",
        emailStatus: "failed",
        error: leave.emailError,
        leave
      });
    }
  } catch (error) {
    console.error("Error in resendLeaveEmail:", error);
    res.status(500).json({ message: error.message });
  }
};

// 8. RESEND DECISION NOTIFICATION EMAIL (For Vertical Leads & Admins)
exports.resendDecisionEmail = async (req, res) => {
  try {
    const { id } = req.params;

    const leave = await Leave.findById(id).populate("user");

    if (!leave) {
      return res.status(404).json({ message: "Leave record not found" });
    }

    // Authorization: User must be Admin, Founder, OR the Vertical Lead of this vertical
    const isPrivilegedAdmin = req.user.role === "admin" || req.user.role === "founder";
    if (!isPrivilegedAdmin && !canLeadManageLeave(req.user, leave)) {
      return res.status(403).json({ message: "Access denied. Only Admins, Founders, or the team's Vertical Lead can resend decision notifications." });
    }

    // Must be in approved or rejected state
    if (!["approved", "rejected"].includes(leave.status)) {
      return res.status(400).json({
        message: "Decision notifications can only be resent for approved or rejected leaves.",
        currentStatus: leave.status
      });
    }

    // Check if retry is valid (only if failed or never sent)
    if (leave.decisionEmailStatus === "sent") {
      return res.status(400).json({
        message: "Decision email was already successfully delivered to the employee.",
        decisionEmailStatus: "sent"
      });
    }

    // 5 seconds rate-limit cooldown
    const cooldown = checkEmailCooldown(leave.lastDecisionEmailAttemptAt, 5);
    if (cooldown.isRateLimited) {
      return res.status(429).json({
        message: cooldown.message,
        remainingSeconds: cooldown.remainingSeconds
      });
    }

    const employee = leave.user;
    if (!employee || !employee.email) {
      return res.status(400).json({ message: "Cannot send notification: Employee email not found." });
    }

    const isExtraLeave = Boolean(leave.isExtraLeave || leave.type === "extra");
    const financeRecipients = isExtraLeave ? getFinanceEmails() : [];

    // Dispatch decision email
    const emailResult = await sendApprovalEmail({
      employeeEmail: employee.email,
      employeeName: employee.name || "Team Member",
      status: leave.status,
      leave,
      rejectionReason: leave.status === "rejected" ? (leave.rejectionReason || "") : "",
      additionalRecipients: financeRecipients
    });

    leave.decisionEmailAttempts = (leave.decisionEmailAttempts || 0) + 1;
    leave.lastDecisionEmailAttemptAt = new Date();

    if (emailResult && emailResult.success) {
      leave.decisionEmailStatus = "sent";
      leave.decisionEmailError = "";
      await leave.save();
      return res.json({
        message: `Decision notification email delivered to ${employee.email}!`,
        decisionEmailStatus: "sent",
        leave
      });
    } else {
      leave.decisionEmailStatus = "failed";
      leave.decisionEmailError = emailResult?.error || "Failed to deliver decision email via Resend.";
      await leave.save();
      return res.status(502).json({
        message: "Failed to dispatch email to employee. Please retry after cooldown.",
        decisionEmailStatus: "failed",
        error: leave.decisionEmailError,
        leave
      });
    }
  } catch (error) {
    console.error("Error in resendDecisionEmail:", error);
    res.status(500).json({ message: error.message });
  }
};

// 9. GET EMPLOYEE LEAVE DETAILS & HISTORY (Used in Modals / Admin / Lead view)
exports.getEmployeeLeaveDetails = async (req, res) => {
  try {
    const { id } = req.params;

    // 1. Fetch User to get leave balance and details
    const user = await User.findById(id).select("name email leaveBalance yearlyLeaveBalances leaveYear vertical");
    if (!user) {
      return res.status(404).json({ message: "Employee not found" });
    }

    // Authorization check: Must be Admin, Founder, the employee's Vertical Lead, or the employee themselves
    const isSelf = req.user._id.toString() === id;
    const isPrivilegedAdmin = req.user.role === "admin" || req.user.role === "founder";
    const isTheirLead = req.user.isVerticalLead && req.user.vertical === user.vertical;

    if (!isSelf && !isPrivilegedAdmin && !isTheirLead) {
      return res.status(403).json({
        message: "Access denied. You are not authorized to view this employee's records."
      });
    }

    const currentISTYear = getCurrentISTYear();
    const queryYear = req.query.year;
    const isAllYears = queryYear === "all";
    const parsedYear = parseInt(queryYear, 10);
    const selectedYear = !isAllYears && !isNaN(parsedYear) ? parsedYear : currentISTYear;
    const targetBalance = getLeaveBalanceForYear(user, selectedYear);

    // 2. Fetch User's leaves filtered by selected year (or all years if year=all)
    let leaveFilter = { user: id };
    if (!isAllYears) {
      leaveFilter = buildLeaveDateFilter({ year: selectedYear, baseFilter: { user: id } });
    }

    const [leaves, availableYears] = await Promise.all([
      Leave.find(leaveFilter).sort({ fromDate: -1, createdAt: -1 }),
      getAvailableLeaveYears({ user: id })
    ]);

    // Ensure current year, next year, and any yearlyLeaveBalances keys are included
    const yearsSet = new Set(availableYears);
    yearsSet.add(currentISTYear);
    yearsSet.add(currentISTYear + 1);

    if (user.yearlyLeaveBalances) {
      const balanceKeys = typeof user.yearlyLeaveBalances.keys === "function"
        ? Array.from(user.yearlyLeaveBalances.keys())
        : Object.keys(user.yearlyLeaveBalances);
      balanceKeys.forEach((k) => {
        const num = parseInt(k, 10);
        if (!isNaN(num)) yearsSet.add(num);
      });
    }
    const sortedYears = Array.from(yearsSet).sort((a, b) => b - a);

    const formattedLeaves = leaves.map((leave) => {
      const from = new Date(leave.fromDate);
      const to = new Date(leave.toDate);

      return {
        _id: leave._id,
        type: leave.type,
        days: leave.days,
        reason: leave.reason,
        status: leave.status || "pending",
        rejectionReason: leave.rejectionReason || "",
        isPastLeave: Boolean(leave.isPastLeave),
        month: from.toLocaleString("default", { month: "short", timeZone: "Asia/Kolkata" }),
        from: from.toLocaleDateString("en-GB", { timeZone: "Asia/Kolkata" }),
        to: to.toLocaleDateString("en-GB", { timeZone: "Asia/Kolkata" }),
        createdAt: leave.createdAt,
      };
    });

    // 3. Return structured object containing leaves, balance, and available years
    res.json({
      employee: { name: user.name, email: user.email },
      leaveBalance: targetBalance,
      selectedYear: isAllYears ? "all" : selectedYear,
      currentYear: currentISTYear,
      availableYears: sortedYears,
      leaves: formattedLeaves
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// 10. GET LEAD REQUESTS (Admin Only: Fetch all leaves requested by Vertical Leads with server-side filters, pagination & availableYears)
exports.getLeadRequestsForAdmin = async (req, res) => {
  try {
    const { status, year, month, vertical } = req.query;

    // Find all users who are Vertical Leads
    const allLeads = await User.find({ isVerticalLead: true }).select("_id vertical");
    const allLeadIds = allLeads.map((l) => l._id);

    let filteredLeadIds = allLeadIds;
    if (vertical && vertical !== "all") {
      filteredLeadIds = allLeads.filter((l) => l.vertical === vertical).map((l) => l._id);
    }

    const baseFilter = { user: { $in: filteredLeadIds } };

    const filter = buildLeaveDateFilter({ year, month, status, baseFilter });

    const isPaginated = req.query.page !== undefined || req.query.limit !== undefined;
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 25));
    const skip = (page - 1) * limit;

    const query = Leave.find(filter)
      .populate("user", "name email vertical isVerticalLead")
      .sort({ createdAt: -1 });

    if (isPaginated) {
      query.skip(skip).limit(limit);
    }

    const [availableYears, pendingCount, totalFiltered, leadLeaves] = await Promise.all([
      getAvailableLeaveYears(baseFilter),
      // Always count pending across ALL leads (not just the filtered vertical) so the
      // badge on the admin dashboard reflects total pending lead approvals system-wide.
      Leave.countDocuments({ user: { $in: allLeadIds }, status: "pending" }),
      Leave.countDocuments(filter),
      query.exec()
    ]);

    res.json({
      leadLeaves,
      availableYears,
      pendingCount,
      pagination: {
        page,
        limit,
        total: totalFiltered,
        totalPages: Math.ceil(totalFiltered / limit) || 1,
        hasNextPage: page < Math.ceil(totalFiltered / limit),
        hasPrevPage: page > 1
      }
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// GET EMPLOYEE REQUESTS FROM VERTICALS WITHOUT AN ACTIVE LEAD (Admin only)
exports.getUncoveredVerticalRequests = async (req, res) => {
  try {
    const verticals = User.schema.path("vertical").enumValues.filter((vertical) => vertical !== "Operations");
    const coveredVerticals = await User.distinct("vertical", {
      vertical: { $in: verticals },
      isVerticalLead: true,
      isDeleted: { $ne: true },
      role: { $nin: ["admin", "founder"] }
    });
    const covered = new Set(coveredVerticals);
    const uncoveredVerticals = verticals.filter((vertical) => !covered.has(vertical));
    const limit = 25;
    const requestedPage = Math.max(1, parseInt(req.query.page, 10) || 1);
    let filter;
    let total = 0;
    let pendingCount = 0;

    if (uncoveredVerticals.length > 0) {
      const employeeIds = await User.distinct("_id", {
        vertical: { $in: uncoveredVerticals },
        isVerticalLead: { $ne: true },
        role: { $nin: ["admin", "founder"] }
      });
      const baseFilter = { vertical: { $in: uncoveredVerticals }, user: { $in: employeeIds } };
      const pendingFilter = { ...baseFilter, status: "pending" };
      const pendingOnly = req.query.status === "pending";
      filter = pendingOnly ? pendingFilter : baseFilter;
      const pendingTotal = Promise.resolve(Leave.countDocuments(pendingFilter));
      [pendingCount, total] = await Promise.all([
        pendingTotal,
        pendingOnly ? pendingTotal : Leave.countDocuments(baseFilter)
      ]);
    }

    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(requestedPage, totalPages);
    const leaves = total === 0 ? [] : await Leave.find(filter)
      .populate("user", "name email vertical")
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit);
    res.json({
      uncoveredVerticals,
      leaves,
      pendingCount,
      pagination: { page, limit, total, totalPages, hasNextPage: page < totalPages, hasPrevPage: page > 1 }
    });
  } catch (err) {
    console.error("Error fetching requests from verticals without a lead:", err);
    res.status(500).json({ message: "Unable to load requests from verticals without a lead." });
  }
};

// GET SINGLE LEAVE FOR REVIEW (Deep-link endpoint for Vertical Leads & Admins)
exports.getLeaveForReview = async (req, res) => {
  try {
    const leave = await Leave.findById(req.params.id).populate(
      "user",
      "name email vertical isVerticalLead role"
    );

    if (!leave) {
      return res.status(404).json({ message: "Leave record not found." });
    }

    const currentCaller = req.user;
    const isPrivilegedAdmin = currentCaller.role === "admin" || currentCaller.role === "founder";
    const isOwner = Boolean(leave.user && leave.user._id.toString() === currentCaller._id.toString());
    const leaveVertical = leave.vertical || leave.user?.vertical;

    if (isOwner && !isPrivilegedAdmin) {
      return res.status(403).json({
        message: "Vertical Leads cannot approve or reject their own leave requests. Admin approval is required.",
        isOwnLeave: true
      });
    }

    if (!isPrivilegedAdmin && !canLeadManageLeave(currentCaller, leave)) {
      return res.status(403).json({
        message: "Access denied. Only Admins, Founders, or the team's Vertical Lead can review this leave request."
      });
    }

    let targetTab = null;
    if (isPrivilegedAdmin) {
      if (leave.user?.isVerticalLead) {
        targetTab = "leadApprovals";
      } else if (leaveVertical === "Operations") {
        targetTab = "operations";
      }
    }

    res.json({ leave, targetTab });
  } catch (err) {
    console.error("Error fetching leave for review:", err);
    res.status(500).json({ message: err.message });
  }
};

