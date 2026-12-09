export function presenceFresh(lastSeenAt, at = Date.now()) {
  const age = at - Date.parse(lastSeenAt);
  return age >= 0 && age < 15_000;
}
