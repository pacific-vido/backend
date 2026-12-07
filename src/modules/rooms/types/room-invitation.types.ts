import type { InvitableRoomRole } from '../policies/room-membership.policy.js';

export interface RoomInvitationResponse {
  id: string;
  email: string;
  grantedRole: InvitableRoomRole;
  status: 'PENDING';
  expiresAt: string;
  createdAt: string;
}

export interface RoomInvitationListResponse {
  items: RoomInvitationResponse[];
}
