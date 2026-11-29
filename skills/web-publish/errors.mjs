// A failure with a fixed code. `details` holds only fields CONTRACT.md lists:
// never raw tool output, SQL, config values or tokens.
export class PublishError extends Error {
  constructor(code, details = {}) {
    super(code)
    this.code = code
    this.details = details
  }
}

const MAX_PROBLEMS = 100

/** Fails if there are problems. Lists the first 100, with the full count. */
export function refuseWith(code, problems) {
  if (problems.length) throw new PublishError(code, { problems: problems.slice(0, MAX_PROBLEMS), problem_count: problems.length })
}
