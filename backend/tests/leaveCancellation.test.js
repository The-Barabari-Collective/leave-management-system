const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");

const Leave = require("../models/Leave");
const User = require("../models/User");
const emailService = require("../services/emailService");
const leaveController = require("../controllers/leaveController");
const { getISTDateString, isPastDate } = require("../utils/dateUtils");

const createMockRes = () => {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
  return res;
};

const addDaysISTDate = (offsetDays) => {
  const todayStr = getISTDateString(new Date());
  const d = new Date(`${todayStr}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d;
};

describe("dateUtils — IST past-date checks", () => {
  it("identifies yesterday as past and today/tomorrow as not past in IST", () => {
    const refNow = new Date("2026-12-04T10:00:00.000Z"); // 2026-12-04 15:30 IST
    assert.equal(isPastDate(new Date("2026-12-03T00:00:00.000Z"), refNow), true);
    assert.equal(isPastDate(new Date("2026-12-04T00:00:00.000Z"), refNow), false);
    assert.equal(isPastDate(new Date("2026-12-05T00:00:00.000Z"), refNow), false);
  });

  it("handles IST midnight boundaries accurately for ISO timestamp strings", () => {
    // 2026-12-03T18:30:00.000Z is 2026-12-04 00:00:00 IST
    const istMidnightDec4 = new Date("2026-12-03T18:30:00.000Z");
    assert.equal(getISTDateString(istMidnightDec4), "2026-12-04");
    assert.equal(isPastDate("2026-12-03T18:29:59.000Z", istMidnightDec4), true);
    assert.equal(isPastDate("2026-12-03T18:30:00.000Z", istMidnightDec4), false);
    assert.equal(isPastDate("2026-12-03", istMidnightDec4), true);
    assert.equal(isPastDate("2026-12-04", istMidnightDec4), false);
  });
});

describe("leaveController.cancelLeave — past pending leave restrictions", () => {
  let findOneAndUpdateCalled;
  let cancellationFilter;
  let cancellationUpdate;

  beforeEach((t) => {
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-04T10:00:00.000Z") });
    findOneAndUpdateCalled = false;
    cancellationFilter = null;
    cancellationUpdate = null;

    t.mock.method(User, "find", () => ({
      select: async () => []
    }));

    t.mock.method(emailService, "sendCancellationEmail", async () => ({
      success: true
    }));

    t.mock.method(Leave, "findByIdAndUpdate", async () => ({}));
  });

  afterEach((t) => {
    t.mock.restoreAll();
  });

  const mockLeaveLookup = (t, leaveDoc, { match = true } = {}) => {
    t.mock.method(Leave, "findById", () => ({
      populate: async () => leaveDoc
    }));

    t.mock.method(Leave, "findOneAndUpdate", (filter, update) => {
      findOneAndUpdateCalled = true;
      cancellationFilter = filter;
      cancellationUpdate = update;
      return {
        populate: async () => match ? ({
          ...leaveDoc,
          status: "cancelled",
          cancelledFromStatus: leaveDoc.status,
          cancelledAt: new Date()
        }) : null
      };
    });
  };

  it("blocks an employee from cancelling a past single-day pending leave", async (t) => {
    const yesterday = addDaysISTDate(-1);
    const employeeId = "emp-1";

    mockLeaveLookup(t, {
      _id: "leave-1",
      user: { _id: employeeId, name: "Employee", email: "emp@barabaricollective.org", vertical: "EdTech" },
      vertical: "EdTech",
      type: "casual",
      days: 1,
      fromDate: yesterday,
      toDate: yesterday,
      status: "pending",
      isPastLeave: false
    });

    const req = {
      params: { id: "leave-1" },
      user: { _id: employeeId, role: "employee", vertical: "EdTech" }
    };
    const res = createMockRes();

    await leaveController.cancelLeave(req, res);

    assert.equal(res.statusCode, 400);
    assert.equal(res.body.message, "Past pending leave requests cannot be cancelled.");
    assert.equal(findOneAndUpdateCalled, false);
  });

  it("filters by pending status and MongoDB's IST date and stops when the write no longer matches", async (t) => {
    const employee = { _id: "64b000000000000000000001", role: "employee" };
    const leaveId = "64b000000000000000000002";
    mockLeaveLookup(t, {
      _id: leaveId, user: employee, status: "pending", fromDate: addDaysISTDate(0)
    }, { match: false });
    const res = createMockRes();

    await leaveController.cancelLeave({ params: { id: leaveId }, user: employee }, res);

    assert.equal(res.statusCode, 400);
    assert.match(res.body.message, /no longer eligible/);
    assert.equal(cancellationFilter.status, "pending");
    assert.deepEqual(Leave.find(cancellationFilter).cast(Leave).$expr.$and, [
      { $eq: [{ $type: "$fromDate" }, "date"] },
      { $gte: ["$fromDate", { $dateTrunc: { date: "$$NOW", unit: "day", timezone: "Asia/Kolkata" } }] }
    ]);
    assert.equal(emailService.sendCancellationEmail.mock.callCount(), 0);
  });

  for (const { label, caller, isPastLeave, expectedStatus } of [
    { label: "the team's vertical lead (blocked from team cancellation)", caller: { _id: "lead-1", isVerticalLead: true, vertical: "EdTech" }, expectedStatus: 403 },
    { label: "a founder (admin override allowed)", caller: { _id: "founder-1", role: "founder" }, expectedStatus: 200 },
    { label: "another team's vertical lead", caller: { _id: "lead-2", isVerticalLead: true, vertical: "Operations" }, expectedStatus: 403 },
    { label: "the applicant acting as a vertical lead on their own past pending leave", caller: { _id: "emp-1", isVerticalLead: true, vertical: "EdTech" }, expectedStatus: 400 },
    { label: "a founder on a recorded past leave", caller: { _id: "founder-1", role: "founder" }, isPastLeave: true, expectedStatus: 400 }
  ]) {
    it(`applies the cancellation rules to ${label}`, async (t) => {
      mockLeaveLookup(t, {
        _id: "leave-review", user: { _id: "emp-1", vertical: "EdTech" }, vertical: "EdTech",
        status: "pending", fromDate: addDaysISTDate(-1), isPastLeave
      });
      const res = createMockRes();
      await leaveController.cancelLeave({ params: { id: "leave-review" }, user: caller }, res);

      assert.equal(res.statusCode, expectedStatus);
      assert.equal(findOneAndUpdateCalled, expectedStatus === 200);
      if (expectedStatus === 200) {
        assert.equal(cancellationFilter.$expr, undefined);
        assert.equal("cancelledBy" in cancellationUpdate.$set, false);
      }
    });
  }

  it("allows only the lead who submitted a future pending request to cancel it", async (t) => {
    const tomorrow = addDaysISTDate(1);
    const leadId = "lead-1";

    mockLeaveLookup(t, {
      _id: "leave-lead-own",
      user: { _id: leadId, name: "Lead", email: "lead@barabaricollective.org", vertical: "EdTech", isVerticalLead: true },
      vertical: "EdTech",
      type: "casual",
      days: 1,
      fromDate: tomorrow,
      toDate: tomorrow,
      status: "pending",
      isPastLeave: false
    });

    for (const caller of [
      { _id: "other-lead", role: "employee", isVerticalLead: true, vertical: "EdTech" },
      { _id: "admin", role: "admin" },
      { _id: "founder", role: "founder" }
    ]) {
      const res = createMockRes();
      await leaveController.cancelLeave({
        params: { id: "leave-lead-own" },
        user: caller
      }, res);
      assert.equal(res.statusCode, 403);
      assert.equal(findOneAndUpdateCalled, false);
    }

    const res = createMockRes();
    await leaveController.cancelLeave({
      params: { id: "leave-lead-own" },
      user: { _id: leadId, role: "employee", isVerticalLead: true, vertical: "EdTech" }
    }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(findOneAndUpdateCalled, true);
    assert.ok(cancellationFilter.$expr);
    assert.equal("cancelledBy" in cancellationUpdate.$set, false);
  });

  for (const fromDate of [undefined, new Date(NaN)]) {
    it(`blocks employee self-service for start date ${fromDate}`, async (t) => {
      const employee = { _id: "emp-1", role: "employee" };
      mockLeaveLookup(t, { _id: "leave-undated", user: employee, status: "pending", fromDate });
      const res = createMockRes();

      await leaveController.cancelLeave({ params: { id: "leave-undated" }, user: employee }, res);

      assert.equal(res.statusCode, 400);
      assert.match(res.body.message, /start date is missing or invalid/);
      assert.equal(findOneAndUpdateCalled, false);
    });
  }

  it("blocks an employee from cancelling a multi-day pending leave once its start date has passed", async (t) => {
    const yesterday = addDaysISTDate(-1);
    const tomorrow = addDaysISTDate(1);
    const employeeId = "emp-1";

    mockLeaveLookup(t, {
      _id: "leave-2",
      user: { _id: employeeId, name: "Employee", email: "emp@barabaricollective.org", vertical: "EdTech" },
      vertical: "EdTech",
      type: "casual",
      days: 3,
      fromDate: yesterday,
      toDate: tomorrow,
      status: "pending",
      isPastLeave: false
    });

    const req = {
      params: { id: "leave-2" },
      user: { _id: employeeId, role: "employee", vertical: "EdTech" }
    };
    const res = createMockRes();

    await leaveController.cancelLeave(req, res);

    assert.equal(res.statusCode, 400);
    assert.equal(res.body.message, "Past pending leave requests cannot be cancelled.");
    assert.equal(findOneAndUpdateCalled, false);
  });

  it("allows an employee to cancel today's pending leave", async (t) => {
    const today = addDaysISTDate(0);
    const employeeId = "emp-1";

    mockLeaveLookup(t, {
      _id: "leave-3",
      user: { _id: employeeId, name: "Employee", email: "emp@barabaricollective.org", vertical: "EdTech" },
      vertical: "EdTech",
      type: "casual",
      days: 1,
      fromDate: today,
      toDate: today,
      status: "pending",
      isPastLeave: false
    });

    const req = {
      params: { id: "leave-3" },
      user: { _id: employeeId, role: "employee", vertical: "EdTech" }
    };
    const res = createMockRes();

    await leaveController.cancelLeave(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(findOneAndUpdateCalled, true);
    assert.equal(res.body.leave.status, "cancelled");
    assert.equal(res.body.emailSent, true);
    assert.equal(emailService.sendCancellationEmail.mock.callCount(), 1);
  });

  const midnightCases = [
    { label: "1 ms before midnight IST", now: "2026-12-03T18:29:59.999Z", canCancel: true },
    { label: "at midnight IST", now: "2026-12-03T18:30:00.000Z", canCancel: false },
    { label: "1 ms after midnight IST", now: "2026-12-03T18:30:00.001Z", canCancel: false }
  ];

  for (const { label, now, canCancel } of midnightCases) {
    it(`checks an employee's same-day cancellation ${label}`, async (t) => {
      t.mock.timers.setTime(Date.parse(now));
      const employee = { _id: "emp-1", role: "employee", vertical: "EdTech" };
      const leaveDate = new Date("2026-12-03T00:00:00.000Z");
      mockLeaveLookup(t, {
        _id: "leave-midnight",
        user: employee,
        vertical: "EdTech",
        type: "casual",
        days: 1,
        fromDate: leaveDate,
        toDate: leaveDate,
        status: "pending",
        isPastLeave: false
      });
      const res = createMockRes();

      await leaveController.cancelLeave({ params: { id: "leave-midnight" }, user: employee }, res);

      assert.equal(findOneAndUpdateCalled, canCancel);
      assert.equal(emailService.sendCancellationEmail.mock.callCount(), canCancel ? 1 : 0);
      if (canCancel) {
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.leave.status, "cancelled");
      } else {
        assert.equal(res.statusCode, 400);
        assert.equal(res.body.message, "Past pending leave requests cannot be cancelled.");
      }
    });
  }

  it("allows an employee to cancel a future pending leave", async (t) => {
    const tomorrow = addDaysISTDate(1);
    const employeeId = "emp-1";

    mockLeaveLookup(t, {
      _id: "leave-4",
      user: { _id: employeeId, name: "Employee", email: "emp@barabaricollective.org", vertical: "EdTech" },
      vertical: "EdTech",
      type: "casual",
      days: 1,
      fromDate: tomorrow,
      toDate: tomorrow,
      status: "pending",
      isPastLeave: false
    });

    const req = {
      params: { id: "leave-4" },
      user: { _id: employeeId, role: "employee", vertical: "EdTech" }
    };
    const res = createMockRes();

    await leaveController.cancelLeave(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(findOneAndUpdateCalled, true);
    assert.equal(res.body.leave.status, "cancelled");
  });

  it("still allows an Admin to cancel a past-dated pending leave (non-isPastLeave)", async (t) => {
    const yesterday = addDaysISTDate(-1);

    mockLeaveLookup(t, {
      _id: "leave-5",
      user: { _id: "emp-1", name: "Employee", email: "emp@barabaricollective.org", vertical: "EdTech" },
      vertical: "EdTech",
      type: "casual",
      days: 1,
      fromDate: yesterday,
      toDate: yesterday,
      status: "pending",
      isPastLeave: false
    });

    const req = {
      params: { id: "leave-5" },
      user: { _id: "admin-1", role: "admin", vertical: "Operations" }
    };
    const res = createMockRes();

    await leaveController.cancelLeave(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(findOneAndUpdateCalled, true);
  });

  it("still blocks even an Admin from cancelling an explicitly recorded past leave (isPastLeave: true)", async (t) => {
    const yesterday = addDaysISTDate(-1);

    mockLeaveLookup(t, {
      _id: "leave-6",
      user: { _id: "emp-1", name: "Employee", email: "emp@barabaricollective.org", vertical: "EdTech" },
      vertical: "EdTech",
      type: "casual",
      days: 1,
      fromDate: yesterday,
      toDate: yesterday,
      status: "approved",
      isPastLeave: true
    });

    const req = {
      params: { id: "leave-6" },
      user: { _id: "admin-1", role: "admin", vertical: "Operations" }
    };
    const res = createMockRes();

    await leaveController.cancelLeave(req, res);

    assert.equal(res.statusCode, 400);
    assert.match(res.body.message, /Past leaves cannot be cancelled/i);
    assert.equal(findOneAndUpdateCalled, false);
  });
});

describe("lead request review permissions", () => {
  const teamLead = { _id: "lead-1", role: "employee", isVerticalLead: true, vertical: "EdTech" };
  const applicantLead = { _id: "lead-2", role: "employee", isVerticalLead: true, vertical: "EdTech" };
  const employee = { _id: "employee", role: "employee", vertical: "EdTech" };

  it("denies review and both decisions on another lead's request", async (t) => {
    mockPendingRequest(t, applicantLead);
    const write = t.mock.method(Leave, "findOneAndUpdate");
    const request = { params: { id: "leave-id" }, user: teamLead };
    const review = createMockRes();
    await leaveController.getLeaveForReview(request, review);
    assert.equal(review.statusCode, 403);
    for (const status of ["approved", "rejected"]) {
      const decision = createMockRes();
      await leaveController.updateLeaveStatus({
        ...request, body: { status, rejectionReason: "Test reason" }
      }, decision);
      assert.equal(decision.statusCode, 403);
    }
    assert.equal(write.mock.callCount(), 0);
  });

  it("excludes lead and administrator requests from the lead's dashboard query", async (t) => {
    t.mock.method(User, "find", (filter) => ({
      select: async () => filter.$or ? [applicantLead, { _id: "admin" }] : []
    }));
    const find = t.mock.method(Leave, "find", () => ({
      populate: () => ({
        sort: () => ({ exec: async () => [] })
      })
    }));
    t.mock.method(Leave, "countDocuments", async () => 0);
    t.mock.method(Leave, "aggregate", async () => []);

    const res = createMockRes();
    await leaveController.getTeamLeavesForLead({ user: teamLead, query: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(find.mock.calls[0].arguments[0].user.$nin, [
      teamLead._id, applicantLead._id, "admin"
    ]);
  });

  for (const [label, caller, applicant] of [
    ["a lead reviewing an employee's request", teamLead, employee],
    ["an admin reviewing a lead's request", { _id: "admin", role: "admin" }, applicantLead],
    ["a founder reviewing a lead's request", { _id: "founder", role: "founder" }, applicantLead]
  ]) {
    it(`allows ${label} to review and decide it`, async (t) => {
      const leave = mockPendingRequest(t, applicant);
      const write = t.mock.method(Leave, "findOneAndUpdate", () => ({
        populate: async () => ({ ...leave, user: null, status: "rejected" })
      }));
      t.mock.method(Leave, "findByIdAndUpdate", async () => ({}));
      const request = { params: { id: leave._id }, user: caller };
      const review = createMockRes();
      await leaveController.getLeaveForReview(request, review);
      assert.equal(review.body.leave, leave);

      const decision = createMockRes();
      await leaveController.updateLeaveStatus({
        ...request, body: { status: "rejected", rejectionReason: "Test reason" }
      }, decision);
      assert.equal(decision.statusCode, 200);
      assert.equal(write.mock.callCount(), 1);
    });
  }

  function mockPendingRequest(t, user) {
    const leave = { _id: "leave-id", user, vertical: user.vertical, status: "pending" };
    t.mock.method(Leave, "findById", () => ({ populate: async () => leave }));
    return leave;
  }
});
