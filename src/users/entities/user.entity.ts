import type { UserRoleDto } from '../dto/user-role.dto';

export interface UserEntity {
  id: string;
  username: string;
  email?: string;
  firstName: string;
  lastName: string;
  pinHash?: string;
  passwordHash?: string;
  secondFactorEnabled?: boolean;
  role: UserRoleDto;
  accessRoleId?: string;
  accessRoleName?: string;
  isActive: boolean;
  failedLoginAttempts: number;
  lockoutLevel: number;
  lockedUntil?: Date;
  createdAt: Date;
  updatedAt: Date;
  lastVisit?: Date;
  themePreference: string;
  tokenVersion: number;
  workDays?: string[];
  extraDays?: { date: Date; notes?: string }[];
}
