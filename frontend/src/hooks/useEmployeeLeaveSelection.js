import { useState } from "react";
import toast from "react-hot-toast";
import {
  getPendingLeaveCancellationBlockReason,
  PAST_PENDING_CANCELLATION_MESSAGE,
} from "../utils/leaveDateUtils";

export function useEmployeeLeaveSelection() {
  const [selectedLeaveForView, setSelectedLeaveForView] = useState(null);
  const [selectedLeaveForCancel, setSelectedLeaveForCancel] = useState(null);

  const handleCancelLeave = (leave) => {
    const blockReason = getPendingLeaveCancellationBlockReason(leave);
    if (blockReason === "past-start-date") {
      toast.error(PAST_PENDING_CANCELLATION_MESSAGE);
    }
    if (blockReason) return;

    setSelectedLeaveForView(null);
    setSelectedLeaveForCancel(leave);
  };

  return {
    selectedLeaveForView,
    setSelectedLeaveForView,
    selectedLeaveForCancel,
    setSelectedLeaveForCancel,
    handleCancelLeave,
  };
}
