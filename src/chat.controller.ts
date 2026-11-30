import { Controller, Get, UseGuards } from '@nestjs/common';
import { ChatService } from './chat.service';
import { MessagePattern, Payload } from '@nestjs/microservices';
import { RPCContext } from '@app/contracts/utils/crossCuttingConcerns/decorators/rpc-context.decorator';
import { JwtAuthGuard } from '@app/contracts/utils/jwt_token/guards/jwt.guard';
import { date } from 'joi';

@Controller()
export class ChatController {
  constructor(private readonly chatService: ChatService) { }

  @MessagePattern('users-status.check')
  async getPresences(
    @Payload() payload: { userIds: string[] },
  ) {
    console.log(payload.userIds);

    if (!payload.userIds?.length) {
      return [];
    }

    return this.chatService.getUsersPresence(payload.userIds);
  }

  @MessagePattern('message.seen')
  async markAsSeen(
    @Payload() payload: { roomId: string, messageIds: string[] }, @RPCContext() context
  ) {

    if (!payload.messageIds?.length) {
      return [];
    }

    return this.chatService
      .markAsSeen(payload.roomId, payload.messageIds, context);
  }

  @MessagePattern('room.mute')
  async muteRoom(
    @Payload() payload: { roomId: string, durationMinutes: number }, @RPCContext() context
  ) {

    return this.chatService
      .muteRoom(payload.roomId, payload.durationMinutes, context);
  }

  @MessagePattern('rooms.fetch')
  async fetchRooms(@RPCContext() context) {

    return this.chatService
      .getUserRooms(context);
  }

  @MessagePattern('room.join')
  async joinRoom(roomId: string, @RPCContext() context) {
    await this.chatService.joinRoom(roomId, context.sub);
  }

  @MessagePattern('room.messages')
  async getRoomMessages(
    @Payload() payload: { roomId, messageId, limit },
    @RPCContext() context
  ) {
    const parsedLimit = payload.limit ? Number(payload.limit) : 20;

    console.log("helloooooooo", context)

    return await this.chatService.getRoomMessages(
      payload.roomId,
      parsedLimit,
      context,
      payload.messageId
    );
  }

  @MessagePattern('room.pins')
  async getRoomPins(
    @Payload() payload: { roomId },
    @RPCContext() context
  ) {

    return await this.chatService.getPinnedMessages(
      payload.roomId,
      context
    );
  }

  @MessagePattern('room.messages.search')
  async handleSearchRoomMessages(@Payload() payload: { roomId, query, limit, messageId },
    @RPCContext() context
  ) {

    console.log(payload)

    return this.chatService.searchRoomMessages(
      payload.roomId,
      payload.query,
      payload.limit ?? 20,
      context,
      payload.messageId,
    );
  }

  @MessagePattern('user.messages.search')
  async handleSearchUserMessages(@Payload() payload: { query, limit },
    @RPCContext() context
  ) {

    console.log(payload)

    return this.chatService.searchUserMessages(
      context.sub,
      payload.query,
      payload.limit ?? 20,
    );
  }

  @MessagePattern('rooms.search')
  async handleSearchRooms(@Payload() payload: { query, limit },
    @RPCContext() context
  ) {

    console.log(payload)

    return this.chatService.searchRooms(
      context.sub,
      payload.query,
      payload.limit ?? 20,
    );
  }

  @MessagePattern('room.pin')
  async handleTogglePinRoom(
    @Payload() payload: { roomId },
    @RPCContext() context
  ) {
    const userId = context.sub;
    const result = await this.chatService.togglePinRoom(userId, payload.roomId);

    return result;
  }

  @MessagePattern('chat.get-saved-room')
  async getSavedMessagesRoom(@RPCContext() context) {
    return this.chatService.getOrCreateSavedMessagesRoom(context);
  }

  @MessagePattern('room.archive')
  async archiveRoom(
    @Payload() payload: { roomId },
    @RPCContext() context
  ) {
    return await this.chatService.archiveRoom(payload.roomId, context)
  }

  @MessagePattern('room.unarchive')
  async unarchiveRoom(
    @Payload() payload: { roomId },
    @RPCContext() context
  ) {
    return await this.chatService.unarchiveRoom(payload.roomId, context)
  }

  @MessagePattern('room.media.list')
  async getRoomMediaList(
    @Payload()
    data: {
      roomId: string;
      type?: string;
      page?: number;
      limit?: number;
    },
    @RPCContext() context
  ) {
    return await this.chatService.getRoomMediaList(
      {
        roomId: data.roomId,
        type: data.type,
        page: data.page ? Number(data.page) : 1,
        limit: data.limit ? Number(data.limit) : 20,
      },
      context,
    );
  }

}
