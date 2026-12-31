/** Phones and tablets have too little memory to read larger files without being asked. */
export const MOBILE_MAX_BYTES = 60 * 1024 * 1024;

/** Whether the library reads a file of this size in the background. If not, it waits until the file is opened. */
export const isReadInBackground = (size: number, isMobile: boolean): boolean => !isMobile || size <= MOBILE_MAX_BYTES;
