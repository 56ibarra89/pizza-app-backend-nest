import { Transform, type TransformFnParams } from 'class-transformer';
import {
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';

function removeSpaces({ value }: TransformFnParams): unknown {
  const input: unknown = value;
  return typeof input === 'string' ? input.replace(/\s/g, '') : input;
}

export class SecondFactorPasswordDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  currentPassword!: string;
}

export class EnableSecondFactorDto extends SecondFactorPasswordDto {
  @Matches(/^[A-Z2-7]{32}$/, { message: 'La clave del teléfono no es válida.' })
  secret!: string;

  @Transform(removeSpaces)
  @Matches(/^\d{6}$/, { message: 'El código debe tener 6 dígitos.' })
  passcode!: string;
}

export class DisableSecondFactorDto extends SecondFactorPasswordDto {
  /** Sólo hace falta en la nube. */
  @IsOptional()
  @IsString()
  @MaxLength(32)
  @Transform(removeSpaces)
  passcode?: string;
}
