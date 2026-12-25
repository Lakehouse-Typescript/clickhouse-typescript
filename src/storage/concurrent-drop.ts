const DROPPED = /^(?:Database|Table) .+ (?:does not exist|is being dropped)$/s;

/** The result of a read, or undefined if another statement drops the database or the table at the same time. */
export async function unlessDropped<Value>(read: Promise<Value>): Promise<Value | undefined> {
  try {
    return await read;
  } catch (error) {
    // A file that disappears between two steps of the read belongs to a dropped object, too.
    if (error instanceof Error && (DROPPED.test(error.message) || (error as NodeJS.ErrnoException).code === 'ENOENT')) return undefined;
    throw error;
  }
}
