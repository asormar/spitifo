/* Error de Ajustes que se puede reintentar: el texto y, debajo, «Reintentar». */
export default function RetryError({ text, onRetry }) {
  return (
    <p className="settings__err" role="alert">
      {text}
      <br />
      <button type="button" className="settings__act" onClick={onRetry}>
        Reintentar
      </button>
    </p>
  );
}
