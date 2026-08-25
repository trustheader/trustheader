export default function NotFoundPage() {
  return (
    <section aria-labelledby="not-found-heading" data-screen="not-found">
      <p className="eyebrow">404</p>
      <h1 id="not-found-heading">Page not found</h1>
      <p>The address may be mistyped, or the page may have moved.</p>
      <a className="button button-primary" href="/">
        Return to overview
      </a>
    </section>
  );
}
