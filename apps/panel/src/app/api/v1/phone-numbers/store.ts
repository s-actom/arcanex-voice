import { ApiError } from "../../../../server/context";

/** A duplicate number in the organization is an input error, rather than a server conflict. */
export async function refusingDuplicates<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "23505") {
      throw new ApiError(400, "number_already_registered", "This number is already registered.");
    }
    throw error;
  }
}
