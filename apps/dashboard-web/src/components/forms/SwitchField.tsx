import {Switch} from '@gamecrafters/base-ui/react';

export function SwitchField({
  label,
  checked,
  onCheckedChange,
}: {
  label: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <Switch
      className="w-full justify-between rounded border border-line px-3 py-2"
      checked={checked}
      onCheckedChange={onCheckedChange}
    >
      <Switch.Label>{label}</Switch.Label>
      <Switch.Control>
        <Switch.Thumb />
      </Switch.Control>
      <Switch.HiddenInput />
    </Switch>
  );
}
