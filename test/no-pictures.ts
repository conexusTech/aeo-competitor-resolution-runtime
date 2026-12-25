/** The picture half of a read run's gateway, for a job that asks for none. */
const unasked = (): Promise<never> =>
  Promise.reject(new Error("a job that names no captures posted one"));

export const NO_PICTURES = {
  postCapture: unasked,
  postCaptureFailed: unasked,
};
