// Some browsers drop native table roles when CSS replaces the table formatting
// context. Keep the explicit role hierarchy when console.css lays out row cards.
function tablePart(Element, role) {
  return function TablePart(props) {
    return <Element {...props} role={role} />;
  };
}

export const Table = tablePart("table", "table");
export const Head = tablePart("thead", "rowgroup");
export const Body = tablePart("tbody", "rowgroup");
export const Row = tablePart("tr", "row");
export const Cell = tablePart("td", "cell");

export function Heading({ scope, ...props }) {
  const Element = "th";
  return <Element {...props} scope={scope} role={scope === "row" ? "rowheader" : "columnheader"} />;
}

export function Label({ children }) {
  // These labels repeat the real column headers for sighted readers of the cards.
  return (
    <span className="phone-list-label" aria-hidden="true">
      {children}
    </span>
  );
}
