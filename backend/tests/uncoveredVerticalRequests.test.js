const { it } = require("node:test");
const assert = require("node:assert/strict");
const Leave = require("../models/Leave");
const User = require("../models/User");
const { getUncoveredVerticalRequests } = require("../controllers/leaveController");

async function loadQueue(query = {}) {
  const response = {
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
    }
  };
  await getUncoveredVerticalRequests({ query }, response);
  assert.equal(response.statusCode, undefined, JSON.stringify(response.body));
  return response.body;
}

it("shows existing requests when a non-Operations vertical loses its last eligible lead", async (t) => {
  let covered = ["Program", "Placement", "EdTech"];
  const distinct = t.mock.method(User, "distinct", async (field) => (
    field === "vertical" ? covered : ["employee-id"]
  ));
  const originalRequest = { _id: "existing-request", vertical: "Placement", status: "pending" };
  const earlierDecision = { _id: "earlier-request", vertical: "Placement", status: "approved" };
  const requests = [originalRequest, earlierDecision];
  t.mock.method(Leave, "countDocuments", async (filter) =>
    requests.filter((leave) => !filter.status || leave.status === filter.status).length
  );
  const find = t.mock.method(Leave, "find", (filter) => ({
    populate: () => ({
      sort: () => ({
        skip: () => ({
          limit: async () => requests.filter((leave) => !filter.status || leave.status === filter.status)
        })
      })
    })
  }));

  const before = await loadQueue();
  assert.deepEqual(before.uncoveredVerticals, []);
  assert.equal(find.mock.callCount(), 0);
  assert.deepEqual(distinct.mock.calls[0].arguments, ["vertical", {
    vertical: { $in: ["Program", "Placement", "EdTech"] },
    isVerticalLead: true,
    isDeleted: { $ne: true },
    role: { $nin: ["admin", "founder"] }
  }]);

  covered = ["Program", "EdTech"];
  const after = await loadQueue();
  assert.deepEqual(after.uncoveredVerticals, ["Placement"]);
  assert.deepEqual(after.leaves, requests);
  assert.equal(after.pendingCount, 1);
  assert.deepEqual(distinct.mock.calls[2].arguments, ["_id", {
    vertical: { $in: ["Placement"] },
    isVerticalLead: { $ne: true },
    role: { $nin: ["admin", "founder"] }
  }]);
  assert.deepEqual(find.mock.calls[0].arguments[0], {
    vertical: { $in: ["Placement"] },
    user: { $in: ["employee-id"] }
  });

  const pending = await loadQueue({ status: "pending", page: "2" });
  assert.deepEqual(pending.leaves, [originalRequest]);
  assert.equal(pending.pagination.page, 1);

  covered = ["Program", "Placement", "EdTech"];
  assert.deepEqual((await loadQueue()).uncoveredVerticals, []);
});
