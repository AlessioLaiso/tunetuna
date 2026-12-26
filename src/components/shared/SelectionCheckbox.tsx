import { Check } from 'lucide-react'
import type { Selectable } from '../../hooks/useSelectable'

interface SelectionCheckboxProps {
  selection: Selectable
  /** For rows without artwork: centered over the track number */
  plain?: boolean
}

/**
 * Select mode checkbox, laid over the top left of the artwork so rows don't shift. The parent must
 * be positioned.
 */
export default function SelectionCheckbox({ selection, plain = false }: SelectionCheckboxProps) {
  if (!selection.selecting || !selection.selectable) return null

  const box = (
    <span
      className={`w-5 h-5 rounded border-2 flex items-center justify-center flex-shrink-0 ${selection.selected
        ? 'bg-[var(--accent-fill)] border-[var(--accent-fill)]'
        : `border-white ${plain ? '' : 'bg-black/50'}`
      }`}
    >
      {selection.selected && <Check className="w-3.5 h-3.5 text-white" strokeWidth={3} />}
    </span>
  )

  return (
    <span className={`absolute pointer-events-none ${plain ? 'inset-0 flex items-center justify-center' : 'top-1 left-1'}`}>
      {box}
    </span>
  )
}
