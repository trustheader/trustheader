export const SOURCE_AVAILABILITY_PATH = '/source';

export const SOURCE_AVAILABILITY_NOTICE = [
  'This service is licensed under the GNU Affero General Public License, version 3.',
  'The complete corresponding source for the version running here is available from the operator of this instance.',
  'Ask the operator for the exact source revision and build configuration used for this deployment.',
  'Reference-data licences, provenance and attribution are recorded in docs/data-sources/README.md in that source tree.',
].join('\n\n');

export function isSourceAvailabilityPath(pathname: string): boolean {
  return (
    pathname === SOURCE_AVAILABILITY_PATH ||
    pathname === `${SOURCE_AVAILABILITY_PATH}/`
  );
}

export function sourceAvailabilityResponse(): Response {
  return new Response(`${SOURCE_AVAILABILITY_NOTICE}\n`, {
    status: 200,
    headers: {
      'cache-control': 'public, max-age=300',
      'content-type': 'text/plain; charset=utf-8',
    },
  });
}
