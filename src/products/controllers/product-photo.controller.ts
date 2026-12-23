import {
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Put,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBody, ApiConsumes, ApiProduces, ApiTags } from '@nestjs/swagger';
import { memoryStorage } from 'multer';
import { Permissions, Roles, UserRoleDto } from '../../common';
import { ProductPhotoService } from '../services/product-photo.service';

@ApiTags('products')
@Controller('products/:id/photo')
export class ProductPhotoController {
  constructor(private readonly photos: ProductPhotoService) {}

  @Get()
  @Permissions('products.read')
  @ApiProduces('image/webp')
  @Header('Cache-Control', 'private, no-store')
  async read(@Param('id', ParseUUIDPipe) id: string) {
    return new StreamableFile(await this.photos.read(id), {
      type: 'image/webp',
    });
  }

  @Put()
  @Roles(UserRoleDto.admin)
  @Permissions('products.manage')
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: { file: { type: 'string', format: 'binary' } },
    },
  })
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 0 },
    }),
  )
  upload(
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    return this.photos.upload(id, file);
  }

  @Delete()
  @HttpCode(204)
  @Roles(UserRoleDto.admin)
  @Permissions('products.manage')
  remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.photos.remove(id);
  }
}
