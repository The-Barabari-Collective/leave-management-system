const isRegularEmployee = (user) =>
  Boolean(user && !user.isVerticalLead && user.role !== "admin" && user.role !== "founder");

module.exports = { isRegularEmployee };
