import { Transform, Type } from 'class-transformer';
import {
  IsArray,
  IsEnum,
  IsInt,
  IsISO8601,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { normalizeRuc } from './normalize-ruc.transform';
import { OrderPaymentDto } from './order-payment.dto';
import { OrderTypeDto } from './order-type.dto';
import { OrderStatusDto } from './order-status.dto';
import { OrderPromotionSourceDto } from './order-promotion-source.dto';

export class FinalizeOrderDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  paymentAttemptId?: string;

  @IsOptional()
  @IsISO8601({ strict: true })
  expectedUpdatedAt?: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => OrderPaymentDto)
  payments?: OrderPaymentDto[];

  @IsOptional()
  @IsString()
  customerId?: string;

  @IsOptional()
  @IsString()
  customerSnapshotName?: string;

  @IsOptional()
  @IsString()
  customerPhone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  @Transform(normalizeRuc)
  customerRuc?: string;

  @IsOptional()
  @IsEnum(OrderTypeDto)
  orderType?: OrderTypeDto;

  @IsOptional()
  @IsString()
  customerAddress?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  finalTotal?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  subTotal?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  discountAmount?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  taxAmount?: number;

  @IsOptional()
  @IsInt()
  cuponId?: number;

  @IsOptional()
  @IsString()
  promotionCode?: string;

  @IsOptional()
  @IsEnum(OrderPromotionSourceDto)
  promotionSource?: OrderPromotionSourceDto;

  @IsOptional()
  @IsInt()
  discountId?: number;

  @IsOptional()
  @IsInt()
  happyHourId?: number;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  certificateSerials?: string[];

  @IsOptional()
  @IsEnum(OrderStatusDto)
  status?: OrderStatusDto;
}
