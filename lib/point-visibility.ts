/** The request flag only expresses the viewer's display preference. API routes
 * must still enforce the authenticated account's role before returning values. */
export function requestHasPointAccess(req: Request, _userId?: string) {
  return req.headers.get("x-hidc-show-points") === "1";
}
