export function isFastServiceTierPlan(planType: string) {
  const plan = planType.trim().toLowerCase().replace(/[\s_-]+/g, "");
  return ["pro", "prolite", "pro20", "pro20x"].includes(plan);
}
