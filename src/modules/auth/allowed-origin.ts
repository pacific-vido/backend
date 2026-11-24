export function allowedFrontendOrigin(frontendUrl: string): string {
  return new URL(frontendUrl).origin;
}
