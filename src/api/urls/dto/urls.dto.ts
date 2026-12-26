import {
  IsUrl,
  IsNotEmpty,
  IsDateString,
  IsOptional,
  IsString,
  Matches,
  IsArray,
  ArrayNotEmpty,
  ArrayMaxSize,
  MinLength,
  MaxLength,
  IsBoolean,
  IsInt,
  Min,
  Max,
} from 'class-validator';
import { Type } from 'class-transformer';

const CUSTOM_CODE_PATTERN = /^[A-Za-z0-9_-]{3,30}$/;

export const BATCH_MAX_SIZE = 100;

export class UrlDetailsDto {
  @IsNotEmpty()
  @IsUrl()
  original_url!: string;

  @IsOptional()
  @IsDateString()
  expiry_date?: string;

  @IsOptional()
  @IsString()
  @Matches(CUSTOM_CODE_PATTERN, {
    message:
      'custom_code must be 3-30 characters long and contain only letters, numbers, "-" or "_"',
  })
  custom_code?: string;

  @IsOptional()
  @IsString()
  @MinLength(6)
  @MaxLength(72)
  password?: string;
}

export class UpdateShortCodeDto {
  @IsString()
  @Matches(CUSTOM_CODE_PATTERN, {
    message:
      'new_short_code must be 3-30 characters long and contain only letters, numbers, "-" or "_"',
  })
  new_short_code!: string;

  @IsOptional()
  @IsString()
  @MinLength(6)
  @MaxLength(72)
  password?: string;

  @IsOptional()
  @IsBoolean()
  clearPassword?: boolean;
}

export class DeleteShortCode {
  @IsOptional()
  @IsString()
  @MinLength(6)
  @MaxLength(72)
  password?: string;
}

export class ListUrlsQueryDto {
  // Query params arrive as strings; @Type converts "2" to 2 before validation.
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1_000_000)
  page: number = 1;
}

/**
 * Structural validation only: an entry that is not a valid URL must not
 * reject the whole batch, it becomes a per-entry failure instead.
 */
export class BatchShortenDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(BATCH_MAX_SIZE)
  @IsString({ each: true })
  urls!: string[];
}
