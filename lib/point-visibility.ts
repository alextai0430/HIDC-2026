/** The header is only a display preference. API routes must enforce the
 * authenticated account's role. Protected organizers default to visible. */
export function requestHasPointAccess(req: Request) {
  const preference = req.headers.get("x-hidc-show-points");
  return preference === null || preference === "1";
}
