export interface CarriedIdentifierState {
  identifier?: string;
}

export function readCarriedIdentifier(locationState: unknown): string {
  if (
    locationState &&
    typeof locationState === 'object' &&
    'identifier' in locationState &&
    typeof (locationState as CarriedIdentifierState).identifier === 'string'
  ) {
    return (locationState as CarriedIdentifierState).identifier!.trim();
  }
  return '';
}
