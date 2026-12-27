import type { UserRoleDto } from './user-role.dto';

export interface UserResponseDto {
  id: string;
  username: string;
  email?: string;
  firstName: string;
  lastName: string;
  hasPin?: boolean;
  secondFactorEnabled?: boolean;
  role: UserRoleDto;
  accessRoleId?: string;
  accessRoleName?: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  lastVisit?: string;
  themePreference: string;
  workDays?: string[];
  extraDays?: { date: string; notes?: string }[];
}
