export class BootstrapSuperAdminError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BootstrapSuperAdminError';
  }
}
