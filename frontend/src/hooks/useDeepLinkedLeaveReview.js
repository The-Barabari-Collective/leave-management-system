import { useEffect, useRef } from "react";
import { useSearchParams } from "react-router-dom";
import toast from "react-hot-toast";
import API from "../api/axiosConfig";
import { useAuth } from "../context/AuthContext";
import {
  clearPendingReviewLeaveId,
  getPendingReviewLeaveId,
  isValidLeaveId,
  savePendingReviewLeaveId
} from "../utils/reviewRedirect";

/**
 * Fetches and opens a deep-linked leave request from the URL or post-login storage.
 */
export default function useDeepLinkedLeaveReview(onLeaveLoaded) {
  const { setUser } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const onLeaveLoadedRef = useRef(onLeaveLoaded);

  useEffect(() => {
    onLeaveLoadedRef.current = onLeaveLoaded;
  }, [onLeaveLoaded]);

  const queryLeaveId = searchParams.get("leaveId");
  const storedLeaveId = getPendingReviewLeaveId();
  const targetLeaveId = queryLeaveId || storedLeaveId;

  useEffect(() => {
    if (!targetLeaveId) return;

    if (!isValidLeaveId(targetLeaveId)) {
      clearPendingReviewLeaveId();
      if (queryLeaveId) {
        setSearchParams((prev) => {
          const next = new URLSearchParams(prev);
          next.delete("leaveId");
          return next;
        }, { replace: true });
      }
      return;
    }

    const controller = new AbortController();

    const cleanupDeepLink = () => {
      clearPendingReviewLeaveId();
      if (queryLeaveId) {
        setSearchParams((prev) => {
          const next = new URLSearchParams(prev);
          next.delete("leaveId");
          return next;
        }, { replace: true });
      }
    };

    API.get(`/leave/review/${targetLeaveId}`, { signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return;

        if (res.data?.leave) {
          const { status } = res.data.leave;
          if (status && status !== "pending") {
            toast(`This request was already ${status}.`, { icon: "ℹ️" });
          }
          onLeaveLoadedRef.current?.(res.data);
        }
        cleanupDeepLink();
      })
      .catch((err) => {
        if (controller.signal.aborted) return;

        const status = err.response?.status;
        if (status === 401) {
          savePendingReviewLeaveId(targetLeaveId);
          setUser(null);
          return;
        }
        if (status === 403 || status === 404) {
          cleanupDeepLink();
        }
        const data = err.response?.data;
        if (data?.isOwnLeave) {
          toast(data.message, { icon: "ℹ️" });
        } else {
          toast.error(data?.message || "Unable to open the requested leave.");
        }
      });

    return () => controller.abort();
  }, [targetLeaveId, queryLeaveId, setSearchParams, setUser]);
}
