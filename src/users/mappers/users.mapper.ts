import type { UserEntity } from '../entities/user.entity';
import type { UserResponseDto } from '../dto/user-response.dto';

export function toUserResponseDto(entity: UserEntity): UserResponseDto {
  return {
    id: entity.id,
    username: entity.username,
    email: entity.email,
    firstName: entity.firstName,
    lastName: entity.lastName,
    hasPin: Boolean(entity.pinHash),
    secondFactorEnabled: Boolean(entity.secondFactorEnabled),
    role: entity.role,
    accessRoleId: entity.accessRoleId,
    accessRoleName: entity.accessRoleName,
    isActive: entity.isActive,
    createdAt: entity.createdAt.toISOString(),
    updatedAt: entity.updatedAt.toISOString(),
    lastVisit: entity.lastVisit ? entity.lastVisit.toISOString() : undefined,
    themePreference: entity.themePreference,
    workDays: entity.workDays,
    extraDays: entity.extraDays?.map((ed) => ({
      date: ed.date.toISOString(),
      notes: ed.notes,
    })),
  };
}
