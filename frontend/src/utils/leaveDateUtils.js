const IST_DATE_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Kolkata",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/**
 * Returns today's calendar date as a YYYY-MM-DD string in Indian Standard Time (Asia/Kolkata).
 */
const getTodayISTString = (referenceDate) => {
  return IST_DATE_FORMATTER.format(referenceDate);
};

/**
 * Normalizes a leave date input (ISO string, Date, YYYY-MM-DD, or DD/MM/YYYY) into a YYYY-MM-DD string in IST.
 */
const getLeaveDateISTString = (dateInput) => {
  if (!dateInput) return null;

  if (typeof dateInput === "string") {
    const trimmed = dateInput.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      return trimmed;
    }
    const dmyMatch = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(trimmed);
    if (dmyMatch) {
      const [, day, month, year] = dmyMatch;
      return `${year}-${month}-${day}`;
    }
  }

  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (isNaN(d.getTime())) return null;
  return IST_DATE_FORMATTER.format(d);
};

export const PAST_PENDING_CANCELLATION_MESSAGE =
  "Past pending leave requests cannot be cancelled.";

// A null reason means the employee can cancel this request.
export const getPendingLeaveCancellationBlockReason = (leave, referenceDate = new Date()) => {
  if (!leave || leave.status !== "pending" || leave.isPastLeave) {
    return "unavailable";
  }

  const startDate = getLeaveDateISTString(leave.fromDate || leave.from);
  if (!startDate) return "unavailable";
  if (startDate < getTodayISTString(referenceDate)) {
    return "past-start-date";
  }

  return null;
};
