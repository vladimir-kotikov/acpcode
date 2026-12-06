/** Runs `step` on each item in turn, each once the last one settles;
 *  answers the results in order. A rejection stops the rest. */
export const sequentially = <T, R>(
  items: Iterable<T>,
  step: (item: T) => Promise<R>,
): Promise<R[]> =>
  [...items].reduce<Promise<R[]>>(
    (done, item) =>
      done.then(results => step(item).then(result => [...results, result])),
    Promise.resolve([]),
  );
