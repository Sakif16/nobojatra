/**
 * The "Avoid tolls" choice, the same in the planner and on saved trips. Show
 * it only where routes have toll information.
 */
export default function AvoidTollsField({ checked, onChange }: {
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="flex min-h-12 cursor-pointer items-center justify-between gap-3 rounded-xl border border-input bg-background/60 px-3 py-1.5 focus-within:ring-2 focus-within:ring-ring">
      <span className="text-sm font-medium text-foreground">Avoid tolls</span>
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="size-5 shrink-0 cursor-pointer accent-primary outline-none"
      />
    </label>
  );
}
