/** For work that can be asked for again before it ends: each call starts a run and returns whether that run is still the newest, so
 * an older one that ends later says nothing over it. */
export function newestOnly(): () => () => boolean {
  let runs = 0;
  return () => {
    const mine = ++runs;
    return () => mine === runs;
  };
}
