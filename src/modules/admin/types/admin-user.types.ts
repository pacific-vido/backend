import { GlobalRole } from '../../../generated/prisma/client.js';

export interface AdminUserResponse {
  id: string;
  email: string;
  displayName: string;
  globalRole: GlobalRole;
  emailVerified: boolean;
  disabledAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AdminUserListResponse {
  items: AdminUserResponse[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

export interface AdminUserRecord {
  id: string;
  email: string;
  displayName: string;
  globalRole: string;
  emailVerifiedAt: Date | null;
  disabledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}
