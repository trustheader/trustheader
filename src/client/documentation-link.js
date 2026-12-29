const documentationRoot = "https://docs.trustheader.app/";

/** Link to a published page without leaving the console or sending its address as a referrer. */
export function documentationLink(path = "") {
  return { href: `${documentationRoot}${path}`, target: "_blank", rel: "noreferrer" };
}
