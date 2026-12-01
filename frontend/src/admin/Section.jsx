/* eslint-disable react/prop-types -- internal component; the project does not use PropTypes */

/** A console panel: numbered code, title, optional status on the right. */
function Section({ id, code, title, aside, children }) {
  return (
    <section className="adm-section" id={id} aria-labelledby={`${id}-title`}>
      <span className="adm-corner tl" aria-hidden="true" />
      <span className="adm-corner br" aria-hidden="true" />
      <header>
        <div className="adm-section-title">
          {code && <span className="adm-code">{code}</span>}
          <h2 id={`${id}-title`}>{title}</h2>
        </div>
        {aside}
      </header>
      {children}
    </section>
  )
}

export default Section
