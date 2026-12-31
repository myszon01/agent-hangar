/**
 * The launch token this tab keeps for a session's next terminal (section 5.4), after a start request (launch,
 * Resume, Restart fresh): the new run's token, or, when the request fails (a second click, a 409), the token that
 * was already on its way: a failed start never takes the tab's claim away.
 */
export function nextLaunchToken(before: Promise<string | undefined> | undefined, started: Promise<{ launchToken?: string }>): Promise<string | undefined> {
  return started.then(
    (r) => r.launchToken,
    () => before ?? undefined,
  );
}
