/** «Chiedi a Poly»: scrive una richiesta già preparata nella chat dell'assistente AI. Non la manda: la controlla e la invia l'utente. */
export function AskButton({ onAsk, label = 'Chiedi a Poly', compact }: { onAsk: () => void; label?: string; compact?: boolean }) {
  return (
    <button
      className={compact ? 'ask-btn compact' : 'ask-btn'}
      onClick={(e) => {
        e.stopPropagation()
        onAsk()
      }}
      title="Scrive la richiesta nella chat dell’assistente AI: la controlli e la mandi tu"
      aria-label={label}
    >
      <span aria-hidden>✦</span>
      {!compact && ` ${label}`}
    </button>
  )
}
