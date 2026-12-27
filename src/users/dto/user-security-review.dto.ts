export interface UserSecurityReviewDto {
  activeUsers: number;
  activeAdmins: number;
  /** No pueden entrar en la nube, donde el PIN no abre sesión. */
  usersWithoutPassword: string[];
  adminsWithoutSecondFactor: string[];
  /** El PIN de la instalación (SEED_ADMIN_PIN) todavía abre una cuenta. */
  initialPinInUse: boolean;
  /** La API usa el superusuario de PostgreSQL. */
  databaseSuperuser: boolean;
}
