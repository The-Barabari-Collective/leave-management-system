const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

const sentCalls = [];

// Mock Resend before loading emailService so no real network requests are made
const resendPath = require.resolve("resend");
require.cache[resendPath] = {
  id: resendPath,
  filename: resendPath,
  loaded: true,
  exports: {
    Resend: class MockResend {
      constructor() {
        this.emails = {
          send: async (payload, options) => {
            sentCalls.push({ payload, options });
            return { data: { id: `mock-id-${sentCalls.length}` }, error: null };
          }
        };
      }
    }
  }
};

process.env.RESEND_API_KEY = "test_resend_key";
process.env.FRONTEND_URL = "https://leaveportal.barabaricollective.org";

const User = require("../models/User");
const { sendLeaveEmail } = require("../services/emailService");
const { getNotificationRecipients } = require("../utils/recipientUtils");

const baseLeave = {
  _id: "65f1a2b3c4d5e6f7a8b9c0d1",
  type: "casual",
  fromDate: "2026-12-01T00:00:00.000Z",
  toDate: "2026-12-02T00:00:00.000Z",
  days: 2,
  reason: "Family event",
  isPastLeave: false
};

describe("sendLeaveEmail — who gets the Review & Approve button", () => {
  beforeEach(() => {
    sentCalls.length = 0;
  });

  it("sends the Review & Approve button only to Vertical Lead(s) for a regular employee", async () => {
    const result = await sendLeaveEmail({
      leave: baseLeave,
      employee: {
        name: "Asha",
        email: "asha@barabaricollective.org",
        vertical: "Tech",
        isVerticalLead: false
      },
      verticalLeadEmails: ["lead@barabaricollective.org"],
      adminEmails: ["admin@barabaricollective.org"],
      founderEmails: "founder@barabaricollective.org",
      recipients: [
        "lead@barabaricollective.org",
        "teammate@barabaricollective.org",
        "admin@barabaricollective.org"
      ]
    });

    assert.equal(result.success, true);
    assert.equal(sentCalls.length, 2);

    const approverCall = sentCalls.find((c) => /-approver-[a-f0-9]{16}$/.test(c.options?.idempotencyKey));
    const visibilityCall = sentCalls.find((c) => /-visibility-[a-f0-9]{16}$/.test(c.options?.idempotencyKey));

    assert.ok(approverCall, "Expected an approver email call");
    assert.ok(visibilityCall, "Expected a visibility email call");

    assert.deepEqual(approverCall.payload.to, ["lead@barabaricollective.org"]);
    assert.match(approverCall.payload.subject, /^\[Action Needed\] /);
    assert.match(approverCall.payload.html, /\/review-leave\/65f1a2b3c4d5e6f7a8b9c0d1/);

    assert.deepEqual(visibilityCall.payload.to, [
      "admin@barabaricollective.org",
      "founder@barabaricollective.org",
      "teammate@barabaricollective.org"
    ]);
    assert.doesNotMatch(visibilityCall.payload.subject, /^\[Action Needed\] /);
    assert.match(visibilityCall.payload.html, /shared with you for visibility/i);
  });

  it("falls back to Admins & Founders when a vertical has no eligible Vertical Lead (e.g. Operations)", async () => {
    const result = await sendLeaveEmail({
      leave: baseLeave,
      employee: {
        name: "Rohan",
        email: "rohan@barabaricollective.org",
        vertical: "Operations",
        isVerticalLead: false
      },
      verticalLeadEmails: [],
      adminEmails: ["admin@barabaricollective.org"],
      founderEmails: "founder@barabaricollective.org",
      recipients: ["teammate@barabaricollective.org", "admin@barabaricollective.org"]
    });

    assert.equal(result.success, true);
    assert.equal(sentCalls.length, 2);

    const approverCall = sentCalls.find((c) => /-approver-[a-f0-9]{16}$/.test(c.options?.idempotencyKey));
    const visibilityCall = sentCalls.find((c) => /-visibility-[a-f0-9]{16}$/.test(c.options?.idempotencyKey));

    assert.deepEqual(approverCall.payload.to, [
      "admin@barabaricollective.org",
      "founder@barabaricollective.org"
    ]);
    assert.match(approverCall.payload.html, /\/review-leave\/65f1a2b3c4d5e6f7a8b9c0d1/);
    assert.deepEqual(visibilityCall.payload.to, ["teammate@barabaricollective.org"]);
  });

  it("sends the Review & Approve button only to Admins & Founders when a Vertical Lead applies", async () => {
    const result = await sendLeaveEmail({
      leave: baseLeave,
      employee: {
        name: "Priya",
        email: "priya@barabaricollective.org",
        vertical: "Program",
        isVerticalLead: true
      },
      verticalLeadEmails: ["otherlead@barabaricollective.org"],
      adminEmails: ["admin@barabaricollective.org"],
      founderEmails: "founder@barabaricollective.org",
      recipients: [
        "priya@barabaricollective.org",
        "teammate@barabaricollective.org",
        "admin@barabaricollective.org"
      ]
    });

    assert.equal(result.success, true);
    const approverCall = sentCalls.find((c) => /-approver-[a-f0-9]{16}$/.test(c.options?.idempotencyKey));
    const visibilityCall = sentCalls.find((c) => /-visibility-[a-f0-9]{16}$/.test(c.options?.idempotencyKey));

    assert.deepEqual(approverCall.payload.to, [
      "admin@barabaricollective.org",
      "founder@barabaricollective.org"
    ]);
    assert.deepEqual(visibilityCall.payload.to, ["teammate@barabaricollective.org"]);
  });

  for (const role of ["admin", "founder"]) {
    it(`sends the review action to other admins and founders when a non-lead ${role} applies`, async () => {
      const applicant = "applicant@barabaricollective.org";
      const lead = "lead@barabaricollective.org";
      const admin = "admin@barabaricollective.org";
      const founder = "founder@barabaricollective.org";
      const result = await sendLeaveEmail({
        leave: baseLeave,
        employee: { email: applicant, role, vertical: "Placement", isVerticalLead: false },
        verticalLeadEmails: [lead],
        adminEmails: role === "admin" ? [admin, applicant] : [admin],
        founderEmails: role === "founder" ? `${founder},${applicant}` : founder,
        recipients: [applicant, lead, admin]
      });

      assert.equal(result.success, true);
      assert.equal(sentCalls.length, 2);
      const action = sentCalls.find(({ payload }) => payload.subject.startsWith("[Action Needed] "));
      const visibility = sentCalls.find((call) => call !== action);
      assert.deepEqual(action?.payload.to, [admin, founder]);
      assert.match(action.payload.html, /\/review-leave\/65f1a2b3c4d5e6f7a8b9c0d1/);
      assert.deepEqual(visibility?.payload.to, [lead]);
      assert.doesNotMatch(visibility.payload.html, /\/review-leave\//);
    });
  }

  it("excludes the applicant even if they are an admin or vertical lead", async () => {
    const result = await sendLeaveEmail({
      leave: baseLeave,
      employee: {
        name: "Admin User",
        email: "admin1@barabaricollective.org",
        vertical: "Operations",
        isVerticalLead: false
      },
      verticalLeadEmails: [],
      adminEmails: ["admin1@barabaricollective.org", "admin2@barabaricollective.org"],
      founderEmails: "founder@barabaricollective.org",
      recipients: ["admin1@barabaricollective.org", "admin2@barabaricollective.org"]
    });

    assert.equal(result.success, true);
    assert.equal(sentCalls.length, 1);
    assert.deepEqual(sentCalls[0].payload.to, [
      "admin2@barabaricollective.org",
      "founder@barabaricollective.org"
    ]);
    assert.ok(!sentCalls[0].payload.to.includes("admin1@barabaricollective.org"));
  });

  it("does not include a Review & Approve button for past leaves", async () => {
    const result = await sendLeaveEmail({
      leave: { ...baseLeave, isPastLeave: true },
      employee: {
        name: "Asha",
        email: "asha@barabaricollective.org",
        vertical: "Tech",
        isVerticalLead: false
      },
      verticalLeadEmails: ["lead@barabaricollective.org"],
      adminEmails: ["admin@barabaricollective.org"],
      founderEmails: "founder@barabaricollective.org",
      recipients: ["lead@barabaricollective.org", "admin@barabaricollective.org"]
    });

    assert.equal(result.success, true);
    assert.equal(sentCalls.length, 1);
    assert.match(sentCalls[0].options?.idempotencyKey, /^leave-65f1a2b3c4d5e6f7a8b9c0d1-past-[a-f0-9]{16}$/);
    assert.doesNotMatch(sentCalls[0].payload.html, /\/review-leave\//);
    assert.doesNotMatch(sentCalls[0].payload.subject, /^\[Action Needed\] /);
  });

  it("reuses keys for unchanged emails and changes only the key for a changed payload", async () => {
    const lead = "lead@barabaricollective.org";
    const input = {
      leave: baseLeave,
      employee: { name: "Asha", email: "asha@barabaricollective.org", vertical: "Tech" },
      verticalLeadEmails: [lead],
      founderEmails: "founder@barabaricollective.org",
      recipients: ["member@barabaricollective.org", "admin@barabaricollective.org"]
    };

    await sendLeaveEmail(input);
    await sendLeaveEmail({ ...input, recipients: [...input.recipients].reverse() });
    await sendLeaveEmail({ ...input, recipients: [...input.recipients, "new@barabaricollective.org"] });

    const [approver, visibility, retryApprover, retryVisibility, changedApprover, changedVisibility] = sentCalls;
    assert.deepEqual(retryApprover, approver);
    assert.deepEqual(retryVisibility, visibility);
    assert.deepEqual(changedApprover, approver);
    assert.notEqual(changedVisibility.options.idempotencyKey, visibility.options.idempotencyKey);
  });
});

describe("getNotificationRecipients — verticalLeadEmails filtering", () => {
  it("excludes admin/founder leads from verticalLeadEmails so sendLeaveEmail falls back to admins", async () => {
    const originalFind = User.find;
    User.find = (query) => ({
      select: async () => {
        if (query.vertical) {
          return [
            { email: "adminlead@barabaricollective.org", isVerticalLead: true, role: "admin" },
            { email: "member@barabaricollective.org", isVerticalLead: false, role: "employee" }
          ];
        }
        return [{ email: "adminlead@barabaricollective.org" }];
      }
    });

    try {
      const res = await getNotificationRecipients({
        _id: "65f1a2b3c4d5e6f7a8b9c0d2",
        email: "emp@barabaricollective.org",
        vertical: "Operations"
      });
      assert.deepEqual(res.verticalLeadEmails, []);
      assert.ok(res.adminEmails.includes("adminlead@barabaricollective.org"));
    } finally {
      User.find = originalFind;
    }
  });
});
