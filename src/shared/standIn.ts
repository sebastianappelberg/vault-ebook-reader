/**
 * For what a part will do once it is built. Each use is marked `// STAND-IN` and names the part. Remove this file
 * along with the last of them.
 */
export const notBuilt = (what: string) => new Error(`${what} isn't built yet`);
