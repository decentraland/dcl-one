export function settleRequest(inFlight: string[], requestId: string) {
  const index = inFlight.indexOf(requestId);
  if (index >= 0) inFlight.splice(index, 1);
  return index >= 0;
}

export function settleRequestAndOlder(inFlight: string[], requestId: string) {
  const index = inFlight.indexOf(requestId);
  if (index >= 0) inFlight.splice(0, index + 1);
  return index >= 0;
}
