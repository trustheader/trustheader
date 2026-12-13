export const SOURCE_AVAILABILITY_PATH = "/source";

export const SOURCE_AVAILABILITY_NOTICE = [
  "This service is licensed under the GNU Affero General Public License, version 3.",
  "The complete corresponding source for the version running here is available from the operator of this instance.",
  "Ask the operator for the exact source revision and build configuration used for this deployment.",
  "Reference-data licences, provenance and attribution are recorded in docs/data-sources/README.md in that source tree.",
].join("\n\n");

export interface SourceAvailabilityOptions {
  readonly repositoryUrl?: string;
  readonly revision?: string;
}

function sanitizeRepositoryUrl(value: string | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function sanitizeRevision(value: string | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.length > 128) return null;
  if (
    [...trimmed].some((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code < 32 || code === 127;
    })
  ) {
    return null;
  }
  return trimmed;
}

export function isSourceAvailabilityPath(pathname: string): boolean {
  return pathname === SOURCE_AVAILABILITY_PATH || pathname === `${SOURCE_AVAILABILITY_PATH}/`;
}

export function sourceAvailabilityResponse(options?: SourceAvailabilityOptions): Response {
  const repositoryUrl = sanitizeRepositoryUrl(options?.repositoryUrl);
  const revision = sanitizeRevision(options?.revision);
  const coordinates: string[] = [];
  if (repositoryUrl !== null) coordinates.push(`Source repository: ${repositoryUrl}`);
  if (revision !== null) coordinates.push(`Source revision: ${revision}`);
  const body =
    coordinates.length === 0
      ? `${SOURCE_AVAILABILITY_NOTICE}\n`
      : `${SOURCE_AVAILABILITY_NOTICE}\n\n${coordinates.join("\n")}\n`;

  return new Response(body, {
    status: 200,
    headers: {
      "cache-control": "private, max-age=300",
      "content-type": "text/plain; charset=utf-8",
    },
  });
}
