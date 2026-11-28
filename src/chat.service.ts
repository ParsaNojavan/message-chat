import { BadRequestException, ForbiddenException, HttpStatus, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import Room from './models/concrete/room';
import { Model, Types } from 'mongoose';
import Message from './models/concrete/message';
import type { MessageDocument } from './models/concrete/message';
import RoomMember from './models/concrete/member';
import { ChatGateway } from './chat.gateway';
import { RoleType } from '@app/contracts/models/enums/role-type';
import MessageDto from '@app/contracts/models/dtos/chat/message.dto';
import Redis from 'ioredis';
import { ClientProxy } from '@nestjs/microservices';
import DataResultDto from '@app/contracts/models/dtos/dataResultDto';
import { ChatType } from '@app/contracts/models/enums/chat-type';
import ReactionDto from '@app/contracts/models/dtos/chat/reaction.dto';
import { NormalizeObjectId } from '@app/contracts/utils/mongoose/normalizeObjectId';
import { firstValueFrom, lastValueFrom } from 'rxjs';
import Context from '@app/contracts/models/dtos/rpcContext';
import { ConfigService } from '@nestjs/config';
import HiddenMessage from './models/concrete/hidden-message';

@Injectable()
export class ChatService {
  private readonly maxPinnedRooms: number;

  constructor(@InjectModel(Room.name) private roomModel: Model<Room>,
    @InjectModel(Message.name) private messageModel: Model<MessageDocument>,
    @InjectModel(RoomMember.name) private memberModel: Model<RoomMember>,
    @InjectModel(HiddenMessage.name) private hiddenMessageModel: Model<HiddenMessage>,
    @Inject('REDIS_CLIENT') private readonly redis: Redis,
    @Inject('notification-client') private notificationClient: ClientProxy,
    @Inject('user-client') private userClient: ClientProxy,
    @Inject('media-client') private mediaClient: ClientProxy,
    private readonly configService: ConfigService) {
    this.maxPinnedRooms = Number(this.configService.get<number>('MAX_PINNED_ROOMS', 5));
  }

  async isUserMemberOfRoom(roomId: string, userId: string): Promise<boolean> {
    const isMember = await this.memberModel.exists({
      roomId: new Types.ObjectId(roomId),
      userId: new Types.ObjectId(userId)
    })

    return !!isMember;
  }

  async joinRoom(roomId: string, userId: string): Promise<void> {
    const room = await this.roomModel.findById(new Types.ObjectId(roomId));
    if (!room) throw new NotFoundException("Room not found");

    console.log(room)

    const existingRoom = await this.memberModel.findOne({
      roomId: new Types.ObjectId(roomId),
      userId: new Types.ObjectId(userId)
    });

    console.log(existingRoom)

    if (!existingRoom) {
      await this.memberModel.create({
        roomId: new Types.ObjectId(roomId),
        userId: new Types.ObjectId(userId),
        role: RoleType.MEMBER,
        joinedAt: new Date(),
      });
    }

  }

  async leaveRoom(roomId: string, userId: string): Promise<void> {
    const result = await this.memberModel.deleteOne({
      roomId: new Types.ObjectId(roomId),
      userId: new Types.ObjectId(userId),
    });

    if (result.deletedCount === 0)
      throw new NotFoundException("You are not a member of this room");
  }

  async getRoomMembers(roomId: string): Promise<RoomMember[]> {
    const members = await this.memberModel
      .find({ roomId: new Types.ObjectId(roomId) })
      .populate('userId', 'username avatar email')
      .exec();

    return members;
  }



  async createMessage(
    roomId: string,
    messageDto: MessageDto,
    media?: {
      mediaId: string;
      url: string;
      thumbnailUrl?: string;
      type: string;
    }[]
  ): Promise<any> {

    const message = await this.messageModel.create({
      roomId: new Types.ObjectId(roomId),
      senderId: new Types.ObjectId(messageDto.senderId),
      content: messageDto.content || '',
      media: media?.map((m) => ({
        ...m,
        mediaId: new Types.ObjectId(m.mediaId),
      })),
      replyTo: messageDto.replyTo ? new Types.ObjectId(messageDto.replyTo) : undefined,
      isForwarded: messageDto.isForwarded || false,
      forwardedFromUser: messageDto.forwardedFromUser ? new Types.ObjectId(messageDto.forwardedFromUser) : undefined,
      forwardedFromRoom: messageDto.forwardedFromRoom ? new Types.ObjectId(messageDto.forwardedFromRoom) : undefined,
    });

    if (message.replyTo) {
      await message.populate({
        path: 'replyTo',
        select: 'content senderId media isForwarded',
      });
    }

    let payload: any = message.toObject ? message.toObject() : message;

    const userIdsToFetch = new Set<string>();

    if (payload.senderId) {
      userIdsToFetch.add(payload.senderId.toString());
    }

    if (payload.replyTo && payload.replyTo.senderId) {
      userIdsToFetch.add(payload.replyTo.senderId.toString());
    }

    if (userIdsToFetch.size > 0) {
      try {
        const usersResponse = await firstValueFrom(
          this.userClient.send('users.details', {
            userIds: Array.from(userIdsToFetch),
          }),
        );

        const usersList = Array.isArray(usersResponse) ? usersResponse : (usersResponse?.data || []);
        const userMap = new Map<string, any>(
          usersList.map((u: any) => [(u.id || u._id).toString(), u]),
        );

        if (payload.senderId) {
          payload.sender = userMap.get(payload.senderId.toString()) || null;
        }

        if (payload.replyTo && payload.replyTo.senderId) {
          payload.replyTo.sender = userMap.get(payload.replyTo.senderId.toString()) || null;
        }
      } catch (err) {
        console.error('Failed to fetch user details for websocket message:', err);
      }
    }

    await this.memberModel.updateMany(
      {
        roomId: NormalizeObjectId.getObjectIdOrString(roomId),
        isHiddenInList: true
      },
      { $set: { isHiddenInList: false } }
    );


    const members = await this.memberModel
      .find({
        roomId: { $in: NormalizeObjectId.getObjectIdOrString(roomId) },
        userId: { $nin: NormalizeObjectId.getObjectIdOrString(messageDto.senderId) },
      })
      .select('userId')
      .lean();

    const recipientIds = members
      .map((m) => m.userId?.toString())
      .filter(Boolean);

    const previewText = message.content || (media?.length ? 'Sent an attachment' : '');

    this.notificationClient.emit('notification.send', {
      senderId: message.senderId.toString(),
      recipientIds: recipientIds,
      messageId: message._id.toString(),
      messagePreview:
        previewText.length > 50
          ? `${previewText.substring(0, 50)}...`
          : previewText,
      roomId: roomId.toString(),
    });

    return payload;
  }

  async setUserOnline(userId: string) {
    const key = `presence:user-status:${userId}`;
    const connectionCount = await this.redis.incr(key);

    if (connectionCount === 1) {
      const eventData = JSON.stringify({ userId, status: 'online' });
      await this.redis.publish('presence:events', eventData);
    }
  }

  async setUserOffline(userId: string) {
    const key = `presence:user-status:${userId}`;
    const connectionCount = await this.redis.decr(key);

    if (connectionCount === 0) {

      const eventData = JSON.stringify({ userId, status: 'offline' });
      await this.redis.publish('presence:events', eventData);

      await this.redis.del(key);
    } else if (connectionCount < 0) {
      await this.redis.del(key);
    }
  }

  async getUsersPresence(userIds: string[]): Promise<Record<string, { status: string; lastSeenAt?: string }>> {
    if (!userIds || userIds.length === 0) return {};

    const statusKeys = userIds.map((id) => `presence:user-status:${id}`);
    const lastSeenKeys = userIds.map((id) => `user:lastseen:${id}`);

    const [connectionCounts, lastSeenValues] = await Promise.all([
      this.redis.mget(statusKeys),
      this.redis.mget(lastSeenKeys),
    ]);

    const result: Record<string, { status: string; lastSeenAt?: string }> = {};

    userIds.forEach((id, index) => {
      const val = connectionCounts[index];
      const count = val ? parseInt(val, 10) : 0;
      const isOnline = count > 0;

      result[id] = {
        status: isOnline ? 'online' : 'offline',
        lastSeenAt: !isOnline ? (lastSeenValues[index] || undefined) : undefined,
      };
    });

    return result;
  }

  async markAsSeen(roomId: string, messageIds: string[], context: Context): Promise<DataResultDto<any>> {

    const userId = context.sub;

    await this.messageModel.updateMany(
      { _id: { $in: messageIds }, roomId: roomId },
      { $set: { isRead: true }, $addToSet: { readBy: userId } }
    );

    this.notificationClient.emit('notification.read', {
      roomId,
      userId,
      messageIds
    });

    await this.redis.publish(`messages:event`, JSON.stringify({
      type: 'messages.seen',
      roomId,
      userId,
      messageIds,
    }
    ));

    return {
      success: true,
      statusCode: HttpStatus.CREATED,
      message: 'messages.seen.successfuly',
      data: {
        roomId,
        userId,
        messageIds,
      }
    }
  }

  async muteRoom(roomId: string, durationMinutes: number, context: Context): Promise<DataResultDto<any>> {

    let mutedUntil: Date | null = null;
    if (durationMinutes > 0) {
      mutedUntil = new Date();
      mutedUntil.setMinutes(mutedUntil.getMinutes() + durationMinutes);
    } else if (durationMinutes === -1) {
      mutedUntil = new Date();
      mutedUntil.setFullYear(mutedUntil.getFullYear() + 100);
    } else if (durationMinutes === 0) {
      mutedUntil = null;
    }

    const result = await this.memberModel.updateOne({
      roomId: { $in: NormalizeObjectId.getObjectIdOrString(roomId) },
      userId: { $in: NormalizeObjectId.getObjectIdOrString(context.sub) }
    }, {
      mutedUntil: mutedUntil
    });

    console.log(result)

    if (result.matchedCount === 0) {
      throw new NotFoundException('room.member.notFound');
    }

    return {
      success: true,
      statusCode: HttpStatus.OK,
      message: 'user.muted.successfuly',
      data: {
        roomId: roomId,
        muted: mutedUntil
      }
    }
  }

  async getUserRooms(context: Context): Promise<DataResultDto<any>> {
    const userId = context.sub;
    const userObjectId = NormalizeObjectId.getObjectIdOrString(userId);

    const memberships = await this.memberModel
      .find({
        userId: { $in: userObjectId },
        isHiddenInList: { $ne: true },
      })
      .populate({
        path: 'roomId',
        match: { deletedAt: null },
        select: 'type name avatar createdAt updatedAt deletedAt',
      })
      .lean()
      .exec();

    const validMemberships = memberships.filter((m) => m.roomId !== null);

    const roomIds = validMemberships.map((m) => (m.roomId as any)._id);

    const lastMessages = await this.messageModel.aggregate([
      {
        $match: {
          roomId: { $in: roomIds },
          deletedAt: null,
        }
      },
      { $sort: { createdAt: -1 } },
      {
        $group: {
          _id: "$roomId",
          lastMessage: { $first: "$$ROOT" }
        }
      }
    ]);

    const lastMessageMap = new Map(lastMessages.map(item => [item._id.toString(), item.lastMessage]));

    const dmRoomIds = memberships
      .filter((m) => (m.roomId as any)?.type === 'DM')
      .map((m) => (m.roomId as any)._id);

    const dmTargetUserIdMap = new Map<string, string>();

    if (dmRoomIds.length > 0) {
      const dmOtherMembers = await this.memberModel
        .find({ roomId: { $in: dmRoomIds }, userId: { $nin: userObjectId } })
        .select('roomId userId')
        .exec();
      dmOtherMembers.forEach((m) => dmTargetUserIdMap.set(m.roomId.toString(), m.userId.toString()));
    }

    const dmTargetUserIds = Array.from(dmTargetUserIdMap.values());
    const userIdsToFetch = new Set<string>([
      ...dmTargetUserIds,
      ...lastMessages.map(m => m.lastMessage.senderId?.toString()).filter(Boolean)
    ]);

    const usersDetailMap = new Map<string, any>();
    const contactsMap = new Map<string, any>();

    const fetchPromises: Promise<any>[] = [];

    if (userIdsToFetch.size > 0) {
      fetchPromises.push(
        firstValueFrom(
          this.userClient.send('users.details', { userIds: Array.from(userIdsToFetch) })
        ).then((usersResponse) => {
          const usersList = Array.isArray(usersResponse) ? usersResponse : (usersResponse?.data || []);
          usersList.forEach((u: any) => {
            const id = (u.id || u._id)?.toString();
            if (id) usersDetailMap.set(id, u);
          });
        }).catch((err) => console.error('Error fetching users:', err))
      );
    }

    if (dmTargetUserIds.length > 0) {
      fetchPromises.push(
        firstValueFrom(
          this.userClient.send('contacts.list', {
            userIds: dmTargetUserIds,
            context
          })
        ).then((contactsResponse) => {
          const contactItems = contactsResponse?.data?.items || [];
          contactItems.forEach((c: any) => {
            const cUserId = (c.contactUserId?._id || c.contactUserId)?.toString();
            if (cUserId) contactsMap.set(cUserId, c);
          });
        }).catch((err) => console.error('Error fetching contacts:', err))
      );
    }

    if (fetchPromises.length > 0) {
      await Promise.all(fetchPromises);
    }
    let presencesMap: Record<string, { status: string; lastSeenAt: string | null }> = {};
    if (dmTargetUserIds.length > 0) {
      const rawPresences = await this.getUsersPresence(dmTargetUserIds);
      presencesMap = Object.fromEntries(
        Object.entries(rawPresences).map(([id, p]) => [
          id,
          { status: p.status, lastSeenAt: p.lastSeenAt ?? null }
        ])
      );
    }

    const rooms = memberships
      .map((member) => {
        const room = member.roomId as any;
        if (!room) return null;

        const roomData: any = {
          id: room._id,
          type: room.type,
          name: room.name,
          avatar: room.avatar,
          mutedUntil: member.mutedUntil || null,
          role: member.role,
          joinedAt: member.joinedAt,
          pinnedAt: member.pinnedAt,
          lastMessage: null,
          isArchived: member.isArchived,
          clearedAt: member.clearedAt || null,
          isHiddenInList: member.isHiddenInList || false,
        };

        const lastMsg = lastMessageMap.get(room._id.toString());
        const isAfterClear = !member.clearedAt || new Date(lastMsg?.createdAt) > new Date(member.clearedAt);

        if (member.isHiddenInList) {
          return null;
        }

        if (lastMsg && isAfterClear) {
          roomData.lastMessage = {
            content: lastMsg.content,
            createdAt: lastMsg.createdAt,
            sender: usersDetailMap.get(lastMsg.senderId?.toString()) || null
          };
        }

        if (room.type === ChatType.SAVED) {
          roomData.name = 'Saved Messages';
          roomData.isSavedMessages = true;
        }

        if (room.type === 'DM') {
          const targetUserId = dmTargetUserIdMap.get(room._id.toString());
          if (targetUserId) {
            roomData.targetUserId = targetUserId;
            const targetUser = usersDetailMap.get(targetUserId);
            const contact = contactsMap.get(targetUserId);
            const presence = presencesMap[targetUserId] || { status: 'offline', lastSeenAt: null };

            if (targetUser) {
              roomData.otherUser = {
                ...targetUser,
                status: presence.status,
                lastSeenAt: presence.lastSeenAt,
              };
              roomData.avatar = targetUser.photoUrl || targetUser.avatar || roomData.avatar;
            } else {
              roomData.otherUser = {
                id: targetUserId,
                status: presence.status,
                lastSeenAt: presence.lastSeenAt,
              };
            }

            if (contact) {
              const contactName = `${contact.customFirstName || ''} ${contact.customLastName || ''}`.trim();
              roomData.name = contactName || `${targetUser?.firstName || ''} ${targetUser?.lastName || ''}`.trim() || 'کاربر';
              roomData.isContact = true;
            } else if (targetUser) {
              roomData.name = `${targetUser.firstName || ''} ${targetUser.lastName || ''}`.trim() || room.name || 'کاربر';
              roomData.isContact = false;
            }
          }
        }

        return roomData;
      })
      .filter((r) => r !== null);

    rooms.sort((a, b) => {
      const aDate = a.pinnedAt ? new Date(a.pinnedAt) : (a.lastMessage?.createdAt ? new Date(a.lastMessage.createdAt) : new Date(0));
      const bDate = b.pinnedAt ? new Date(b.pinnedAt) : (b.lastMessage?.createdAt ? new Date(b.lastMessage.createdAt) : new Date(0));
      return bDate.getTime() - aDate.getTime();
    });

    return {
      success: true,
      statusCode: HttpStatus.OK,
      message: 'rooms.fetched.successfuly',
      data: rooms,
    };
  }

  async getOrCreateSavedMessagesRoom(context: Context): Promise<DataResultDto<any>> {
    const userId = context.sub;
    const userObjectId = new Types.ObjectId(userId);

    const memberships = await this.memberModel
      .find({ userId: userObjectId })
      .select('roomId')
      .lean()
      .exec();

    const roomIds = memberships.map((m) => m.roomId);

    const savedRoom = roomIds.length > 0
      ? await this.roomModel
        .findOne({
          _id: { $in: roomIds },
          type: ChatType.SAVED,
        })
        .lean()
        .exec()
      : null;

    if (savedRoom) {
      return {
        success: true,
        statusCode: HttpStatus.OK,
        message: 'saved-messages.room.fetched',
        data: {
          roomId: savedRoom._id.toString(),
          type: savedRoom.type,
          name: savedRoom.name || 'Saved Messages',
        },
      };
    }

    const newRoom = await this.roomModel.create({
      type: ChatType.SAVED,
      name: 'Saved Messages',
    });

    await this.memberModel.create({
      roomId: newRoom._id,
      userId: userObjectId,
      role: RoleType.OWNER,
      joinedAt: new Date(),
    });

    return {
      success: true,
      statusCode: HttpStatus.CREATED,
      message: 'saved-messages.room.created',
      data: {
        roomId: newRoom._id.toString(),
        type: newRoom.type,
        name: newRoom.name,
      },
    };
  }

  async isUserBlockedInRoom(roomId: string, senderId: string): Promise<boolean> {
    const room = await this.roomModel.findById(roomId).select('type members');

    if (!room) {
      throw new NotFoundException('Room not found');
    }

    if (room.type !== 'DM') {
      return false;
    }

    const otherMember = await this.memberModel.findOne({
      roomId: roomId,
      userId: { $ne: senderId }
    }).select('userId');

    if (!otherMember) {
      return false;
    }

    const redisKey = `user:${otherMember?.userId}:blocks`;
    const blockedData = await this.redis.get(redisKey);

    let isBlocked = false;

    if (blockedData) {
      const blockedUsersList = JSON.parse(blockedData);
      isBlocked = blockedUsersList.includes(senderId.toString());
    }

    return isBlocked;
  }

  async getSharedDmRoom(blockerId: string, blockedId: string): Promise<string> {

    const sharedRooms = await this.memberModel.aggregate([
      {
        $match: {
          userId: { $in: [new Types.ObjectId(blockerId), new Types.ObjectId(blockedId)] }
        }
      },
      {
        $group: {
          _id: '$roomId',
          count: { $sum: 1 }
        }
      },
      {
        $match: { count: 2 }
      }
    ]);

    const sharedRoomIds = sharedRooms.map(room => room._id);
    const dmRoom = await this.roomModel.findOne({
      _id: { $in: sharedRoomIds },
      type: ChatType.DM
    });

    return dmRoom!._id.toString()
  }

  async channelPermission(roomId: string, userId: string) {

    let roomType = await this.redis.get(`room:${roomId}:type`);

    if (!roomType) {
      const room = await this.roomModel.findById(roomId).select('type');
      if (!room) throw new NotFoundException('Room not found');

      roomType = room.type;
      await this.redis.set(`room:${roomId}:type`, roomType)
    }


    if (roomType !== ChatType.CHANNEL) return true;

    const isAdmin = await this.redis.sismember(`channel:${roomId}:admins`, userId);

    if (isAdmin === 1) return true;

    const member = await this.memberModel.findOne({
      roomId: new Types.ObjectId(roomId),
      userId: new Types.ObjectId(userId)
    }).select('role')

    if (member && (member.role === RoleType.ADMIN || member.role === RoleType.OWNER)) {
      await this.redis.sadd(`channel:${roomId}:admins`, userId);
      return true;
    }

    return false;
  }

  async toggleReaction(userId: string, reaction: ReactionDto) {
    const message = await this.messageModel.findById(reaction.messageId);
    if (!message) throw new NotFoundException('message.not-found');

    const existingReactionIndex = message.reactions.findIndex(
      (r) => r.userId.toString() === userId.toString(),
    );

    if (existingReactionIndex > -1) {
      const existingEmoji = message.reactions[existingReactionIndex].emoji;

      if (existingEmoji === reaction.emoji) {
        message.reactions.splice(existingReactionIndex, 1);
      } else {
        message.reactions[existingReactionIndex].emoji = reaction.emoji;
      }
    } else {
      message.reactions.push({
        userId: new Types.ObjectId(userId),
        emoji: reaction.emoji,
      });
    }

    await message.save();

    const plainReactions = message.reactions.map((r: any) =>
      r.toObject ? r.toObject() : { userId: r.userId, emoji: r.emoji },
    );

    const reactionUserIds = Array.from(
      new Set(plainReactions.map((r: any) => r.userId?.toString()).filter(Boolean)),
    );

    let populatedReactions = plainReactions;

    if (reactionUserIds.length > 0) {
      try {
        const usersResponse = await firstValueFrom(
          this.userClient.send('users.details', { userIds: reactionUserIds }),
        );

        const usersList = Array.isArray(usersResponse) ? usersResponse : (usersResponse?.data || []);
        const userMap = new Map<string, any>(
          usersList.map((u: any) => [(u.id || u._id).toString(), u]),
        );

        populatedReactions = plainReactions.map((r: any) => ({
          userId: r.userId,
          emoji: r.emoji,
          user: userMap.get(r.userId?.toString()) || null,
        }));
      } catch (err) {
        console.error('Failed to fetch reaction users for websocket:', err);
      }
    }

    return {
      roomId: message.roomId.toString(),
      messageId: message._id,
      reactions: populatedReactions,
    };
  }

  async getRoomMessages(
    roomId: string,
    limit: number = 20,
    context: Context,
    messageId?: string,
  ) {
    const normalizedRoomId = NormalizeObjectId.getObjectIdOrString(roomId);
    const normalizedUserId = NormalizeObjectId.getObjectIdOrString(context.sub);

    const memberShip = await this.memberModel
      .findOne({ roomId: normalizedRoomId, userId: normalizedUserId })
      .lean()
      .exec();

    if (!memberShip) throw new ForbiddenException('access denied');

    const hiddenMessages = await this.hiddenMessageModel
      .find({ userId: normalizedUserId, roomId: normalizedRoomId })
      .select('messageId')
      .lean()
      .exec();
    const hiddenMessageIds = hiddenMessages.map((h) => h.messageId);

    let cursorDate: Date | null = null;

    if (messageId) {
      const targetMessage = await this.messageModel
        .findOne({
          _id: NormalizeObjectId.getObjectIdOrString(messageId),
          roomId: normalizedRoomId,
        })
        .select('createdAt')
        .lean()
        .exec();

      if (!targetMessage) throw new NotFoundException('Message not found');
      cursorDate = targetMessage.createdAt;
    }

    const query: Record<string, any> = {
      roomId: normalizedRoomId,
      _id: { $nin: hiddenMessageIds },
    };
    if (cursorDate) {
      query.createdAt = { $lt: cursorDate };
    }

    if (memberShip?.clearedAt) {
      query.createdAt = {
        ...(query.createdAt || {}),
        $gt: memberShip.clearedAt,
      };
    }

    const messages = await this.messageModel
      .find(query)
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean()
      .exec();

    const sortedMessages = messages.reverse();

    const replyToIds = Array.from(
      new Set(
        sortedMessages
          .map((m) => m.replyTo?.toString())
          .filter((id): id is string => Boolean(id)),
      ),
    );

    let replyMap = new Map<string, any>();
    if (replyToIds.length > 0) {
      const replyDocs = await this.messageModel
        .find({ _id: { $in: replyToIds } })
        .lean()
        .exec();

      replyMap = new Map(replyDocs.map((d) => [d._id.toString(), d]));
    }

    const allUserIds = new Set<string>();
    for (const msg of sortedMessages) {
      if (msg.senderId) allUserIds.add(msg.senderId.toString());
      if (msg.forwardedFromUser) allUserIds.add(msg.forwardedFromUser.toString());
      if (Array.isArray(msg.reactions)) {
        for (const r of msg.reactions) {
          if (r?.userId) allUserIds.add(r.userId.toString());
        }
      }
      if (msg.replyTo) {
        const replyDoc = replyMap.get(msg.replyTo.toString());
        if (replyDoc?.senderId) allUserIds.add(replyDoc.senderId.toString());
        if (replyDoc?.forwardedFromUser) allUserIds.add(replyDoc.forwardedFromUser.toString());
        if (Array.isArray(replyDoc?.reactions)) {
          for (const rr of replyDoc.reactions) {
            if (rr?.userId) allUserIds.add(rr.userId.toString());
          }
        }
      }
    }

    let userMap = new Map<string, any>();
    const userIdsArray = Array.from(allUserIds);
    if (userIdsArray.length > 0) {
      try {
        const response = await firstValueFrom(
          this.userClient.send('users.details', { userIds: userIdsArray }),
        );
        const users: any[] = response?.data || response || [];
        if (Array.isArray(users)) {
          userMap = new Map(users.map((u) => [(u.id || u._id)?.toString(), u]));
        }
      } catch (error) {
        console.error('Failed to fetch user details:', error);
      }
    }

    const populatedMessages = sortedMessages.map((msg) => {

      if (msg.deletedAt) {
        return {
          _id: msg._id,
          roomId: msg.roomId,
          createdAt: msg.createdAt,
          isDeleted: true,
          sender: userMap.get(msg.senderId?.toString()) || { _id: msg.senderId },
          content: '',
          media: [],
          reactions: [],
          replyTo: null,
          editedAt: null,
          forwardedFromUser: null,
        };
      }

      const sender = userMap.get(msg.senderId?.toString()) || null;
      const forwardedFromUser = msg.forwardedFromUser
        ? userMap.get(msg.forwardedFromUser.toString()) || null
        : null;
      const reactions = Array.isArray(msg.reactions)
        ? msg.reactions.map((r: any) => ({
          ...r,
          user: userMap.get(r.userId?.toString()) || null,
        }))
        : [];

      let replyTo: any = null;
      if (msg.replyTo) {
        const rawReply = replyMap.get(msg.replyTo.toString());
        if (rawReply) {

          const isReplyHiddenForUser =
            hiddenMessageIds.some((id) => id.toString() === rawReply._id.toString()) ||
            (memberShip?.clearedAt && new Date(rawReply.createdAt) <= new Date(memberShip.clearedAt));

          if (rawReply.deletedAt || isReplyHiddenForUser) {
            replyTo = {
              _id: rawReply._id,
              isDeleted: true,
              content: '',
            };
          } else {

            replyTo = {
              ...rawReply,
              sender: userMap.get(rawReply.senderId?.toString()) || null,
              forwardedFromUser: rawReply.forwardedFromUser
                ? userMap.get(rawReply.forwardedFromUser.toString()) || null
                : null,
              reactions: Array.isArray(rawReply.reactions)
                ? rawReply.reactions.map((rr: any) => ({
                  ...rr,
                  user: userMap.get(rr.userId?.toString()) || null,
                }))
                : [],
            };
          }
        }
      }

      return {
        ...msg,
        isDeleted: false,
        sender,
        forwardedFromUser,
        reactions,
        replyTo,
      };
    });

    return {
      messages: populatedMessages,
      hasMore: messages.length === limit,
      nextCursor: populatedMessages.length > 0 ? populatedMessages[0]._id : null,
    };
  }


  async searchRoomMessages(
    roomId: string,
    query: string,
    limit: number = 20,
    context: Context,
    messageId?: string
  ) {
    const normalizedRoomId = NormalizeObjectId.getObjectIdOrString(roomId);
    const normalizedUserId = NormalizeObjectId.getObjectIdOrString(context.sub);

    const memberShip = await this.memberModel
      .findOne({
        roomId: normalizedRoomId,
        userId: normalizedUserId,
      })
      .lean()
      .exec();

    if (!memberShip) {
      throw new ForbiddenException('Access denied to room');
    }

    const trimmedQuery = query?.trim();
    if (!trimmedQuery) {

      return { messages: [], hasMore: false, nextCursor: null };
    }

    const escapedQuery = trimmedQuery.replace(/[-[\]{}()*+?.,\\^$|#]/g, '\\$&');

    const filter: any = {
      roomId: { $in: normalizedRoomId },
      content: { $regex: escapedQuery, $options: 'i' },
    };

    console.log(filter)

    if (messageId) {
      const normalizedMessageId = NormalizeObjectId.getObjectIdOrString(messageId);
      const baseMessage = await this.messageModel
        .findById(normalizedMessageId)
        .lean()
        .exec();

      if (baseMessage) {
        filter.createdAt = { $lt: baseMessage.createdAt };
      }
    }

    const messages = await this.messageModel
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean()
      .exec();

    console.log(messages)

    if (messages.length === 0) {
      return { messages: [], hasMore: false, nextCursor: null };
    }

    const senderIds = [...new Set(messages.map((m) => m.senderId?.toString()).filter(Boolean))];
    let usersMap = new Map();

    if (senderIds.length > 0) {
      try {
        const users = await firstValueFrom(
          this.userClient.send('users.details', { userIds: senderIds }),
        );
        if (Array.isArray(users)) {
          usersMap = new Map(users.map((u: any) => [(u.id || u._id)?.toString(), u]));
        }
      } catch {
        // continue without user details
      }
    }

    const populatedMessages = messages.map((m) => ({
      ...m,
      sender: usersMap.get(m.senderId?.toString()) || null,
    }));

    return {
      messages: populatedMessages,
      hasMore: messages.length === limit,
      nextCursor: messages[messages.length - 1]._id,
    };
  }

  async searchUserMessages(userId: string, query: string, limit = 20): Promise<DataResultDto<any>> {
    if (!query || query.trim() === '') {
      return {
        success: true,
        statusCode: HttpStatus.OK,
        message: 'messages fetched',
        data: [],
      };
    }

    const memberships = await this.memberModel
      .find({
        userId: NormalizeObjectId.getObjectIdOrString(userId),
      })
      .select('roomId')
      .lean();

    const roomIds = memberships.map((m) => m.roomId);
    if (!roomIds.length) {
      return {
        success: true,
        statusCode: HttpStatus.OK,
        message: 'messages fetched',
        data: [],
      };
    }

    const expandedRoomIds = roomIds.reduce((acc: any[], id: any) => {
      acc.push(id);
      if (id) acc.push(id.toString());
      return acc;
    }, []);

    const escapedQuery = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    const messages = await this.messageModel
      .find({
        roomId: { $in: expandedRoomIds },
        content: { $regex: escapedQuery, $options: 'i' },
      })
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();

    if (!messages.length) {
      return {
        success: true,
        statusCode: HttpStatus.OK,
        message: 'messages fetched',
        data: [],
      };
    }

    const senderIds = [...new Set(messages.map((m) => m.senderId?.toString()).filter(Boolean))];
    const messageRoomIds = [...new Set(messages.map((m) => m.roomId?.toString()).filter(Boolean))];

    const [usersResponse, rooms] = await Promise.all([
      senderIds.length
        ? firstValueFrom(this.userClient.send('users.details', senderIds))
        : [],
      messageRoomIds.length
        ? this.roomModel.find({ _id: { $in: messageRoomIds } }).lean()
        : [],
    ]);

    const userMap = new Map(
      usersResponse.data.map((u: any) => [
        (u._id || u.id)?.toString(),
        u,
      ] as [string, any])
    );

    const roomMap = new Map(
      (rooms || []).map((r: any) => [
        r._id.toString(),
        r,
      ] as [string, any])
    );

    return {
      success: true,
      statusCode: HttpStatus.OK,
      message: 'messages fetched successfully',
      data: messages.map((msg) => ({
        ...msg,
        sender: userMap.get(msg.senderId?.toString()) || null,
        room: roomMap.get(msg.roomId?.toString()) || null,
      })),
    };
  }

  async searchRooms(
    userId: string,
    query: string,
    limit = 10,
  ): Promise<DataResultDto<{ myRooms: any[]; globalRooms: any[] }>> {
    if (!query || query.trim() === '') {
      return {
        success: true,
        statusCode: HttpStatus.OK,
        message: 'Search query is empty',
        data: { myRooms: [], globalRooms: [] },
      };
    }

    const cleanQuery = query.trim();
    const escapedQuery = cleanQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regexFilter = { $regex: escapedQuery, $options: 'i' };

    const userMemberships = await this.memberModel
      .find({ userId: NormalizeObjectId.getObjectIdOrString(userId) })
      .select('roomId')
      .lean();

    const myRoomIds = userMemberships.map((m) => m.roomId);

    const expandedMyRoomIds = myRoomIds.reduce((acc: any[], id: any) => {
      if (id) {
        acc.push(id);
        acc.push(id.toString());
      }
      return acc;
    }, []);

    const myNamedRoomsPromise = this.roomModel
      .find({
        _id: { $in: expandedMyRoomIds },
        type: { $in: [ChatType.GROUP, ChatType.CHANNEL] },
        name: regexFilter,
      })
      .limit(limit)
      .lean();

    const myDMRoomsPromise = (async () => {
      const dmRooms = await this.roomModel
        .find({
          _id: { $in: expandedMyRoomIds },
          type: ChatType.DM,
        })
        .select('_id')
        .lean();

      if (dmRooms.length === 0) return [];

      const dmRoomIds = dmRooms.map((r) => r._id);

      const otherMembers = await this.memberModel
        .find({
          roomId: { $in: dmRoomIds },
          userId: { $ne: NormalizeObjectId.getObjectIdOrString(userId) },
        })
        .select('roomId userId')
        .lean();

      if (otherMembers.length === 0) return [];

      const otherUserIds = Array.from(new Set(otherMembers.map((m) => m.userId.toString())));

      const usersResponse = await firstValueFrom(this.userClient.send(
        'users.details',
        { userIds: otherUserIds, query: cleanQuery }
      ));

      const matchedUserIds = new Set(
        (usersResponse || [])
          .filter((u: any) =>
            (u.name && u.name.toLowerCase().includes(cleanQuery.toLowerCase())) ||
            (u.username && u.username.toLowerCase().includes(cleanQuery.toLowerCase()))
          )
          .map((u: any) => u._id?.toString() || u.id?.toString())
      );

      const matchedDmRoomIds = otherMembers
        .filter((m) => matchedUserIds.has(m.userId.toString()))
        .map((m) => m.roomId);

      return this.roomModel
        .find({ _id: { $in: matchedDmRoomIds } })
        .limit(limit)
        .lean();
    })();

    const globalRoomsPromise = this.roomModel
      .find({
        _id: { $nin: expandedMyRoomIds },
        type: { $in: [ChatType.GROUP, ChatType.CHANNEL] },
      })
      .limit(limit)
      .lean();

    const [myNamedRooms, myDMRooms, globalRooms] = await Promise.all([
      myNamedRoomsPromise,
      myDMRoomsPromise,
      globalRoomsPromise,
    ]);

    const myRooms = [...myNamedRooms, ...myDMRooms].slice(0, limit);

    return {
      success: true,
      statusCode: HttpStatus.OK,
      message: 'Rooms search completed successfully',
      data: {
        myRooms,
        globalRooms,
      },
    };
  }

  async togglePinMessage(roomId: string, messageId: string, userId: string): Promise<DataResultDto<any>> {
    const rId = roomId;
    const mId = new Types.ObjectId(messageId);
    const uId = new Types.ObjectId(userId);

    const message = await this.messageModel.findOne({ _id: mId, roomId: rId });
    if (!message) {
      throw new NotFoundException('message not found.');
    }

    console.log(message)

    const room = await this.roomModel.findById(rId);
    if (!room) {
      throw new NotFoundException('room not found');
    }

    console.log(room)

    const isAlreadyPinned = room.pinnedMessages?.some(
      (p: any) => p.messageId?.toString() === messageId
    );

    if (isAlreadyPinned) {
      await this.roomModel.findByIdAndUpdate(rId, {
        $pull: {
          pinnedMessages: { messageId: mId },
        },
      });

      return {
        statusCode: HttpStatus.OK,
        success: true,
        message: 'message unpinned',
        data: {
          action: 'unpinned',
          roomId,
          messageId,
        }
      };
    }

    const pinnedAt = new Date();
    await this.roomModel.findByIdAndUpdate(rId, {
      $push: {
        pinnedMessages: {
          messageId: mId,
          pinnedBy: uId,
          pinnedAt,
        },
      },
    });

    return {
      statusCode: HttpStatus.OK,
      success: true,
      message: 'message pinned successfuly',
      data: {
        action: 'pinned' as const,
        roomId,
        message,
        pinnedAt,
        pinnedBy: uId,
      }
    };
  }

  async unpinMessage(roomId: string, messageId: string) {
    const rId = new Types.ObjectId(roomId);
    const mId = new Types.ObjectId(messageId);

    const result = await this.roomModel.findByIdAndUpdate(
      rId,
      {
        $pull: {
          pinnedMessages: { messageId: mId },
        },
      },
      { new: true }
    );

    if (!result) {
      throw new NotFoundException('room not found');
    }

    return { messageId, roomId };
  }

  async getPinnedMessages(roomId: string, context: Context) {
    const userId = context.sub;

    if (userId) {
      const isMember = await this.memberModel.exists({
        roomId: new Types.ObjectId(roomId),
        userId: userId,
      });
      console.log(isMember)
      if (!isMember) {
        throw new ForbiddenException('access denied');
      }
    }

    const room = await this.roomModel
      .findById(roomId)
      .populate({
        path: 'pinnedMessages.messageId',
      });

    console.log(room)

    if (!room) {
      throw new NotFoundException('room not found');
    }

    return room.pinnedMessages;
  }

  async togglePinRoom(userId: string, roomId: string)
    : Promise<DataResultDto<any>> {
    const userObjId = userId;
    const roomObjId = new Types.ObjectId(roomId);

    const membership = await this.memberModel.findOne({
      roomId: roomObjId,
      userId: userObjId,
    });

    if (!membership) {
      throw new NotFoundException('Access denied');
    }

    if (membership.pinnedAt) {
      membership.pinnedAt = null;
      await membership.save();

      return {
        success: true,
        statusCode: HttpStatus.OK,
        message: 'message.unpinned.successfuly',
        data: {
          isPinned: false,
          pinnedAt: null,
          roomId,
        }
      };
    }

    const currentPinnedCount = await this.memberModel.countDocuments({
      userId: userObjId,
      pinnedAt: { $ne: null },
    });

    if (currentPinnedCount >= this.maxPinnedRooms) {
      throw new BadRequestException('max pin limit reached');
    }

    const now = new Date();
    membership.pinnedAt = now;
    await membership.save();

    return {
      success: true,
      statusCode: HttpStatus.OK,
      message: 'message.pinned.successfuly',
      data: {
        isPinned: true,
        pinnedAt: now,
        roomId
      }
    };
  }

  async archiveRoom(roomId: string, context: Context)
    : Promise<DataResultDto<any>> {

    const isMember = await this.memberModel.exists({
      roomId: new Types.ObjectId(roomId),
      userId: context.sub
    });

    console.log(isMember)

    if (!isMember) throw new NotFoundException('room not found');

    const updatedMember = await this.memberModel.findOneAndUpdate({
      roomId: new Types.ObjectId(roomId),
      userId: context.sub
    },
      {
        isArchived: true
      },
      {
        new: true
      });

    console.log(updatedMember)

    return {
      success: true,
      statusCode: HttpStatus.OK,
      message: 'room.archived.success',
      data: updatedMember
    }
  }

  async unarchiveRoom(roomId: string, context: Context)
    : Promise<DataResultDto<any>> {

    const isMember = await this.memberModel.exists({
      roomId: new Types.ObjectId(roomId),
      userId: context.sub
    });

    console.log(isMember)

    if (!isMember) throw new NotFoundException('room not found');

    const updatedMember = await this.memberModel.findOneAndUpdate({
      roomId: new Types.ObjectId(roomId),
      userId: context.sub
    }, {
      isArchived: false
    },
      {
        new: true
      });

    console.log(updatedMember)

    return {
      success: true,
      statusCode: HttpStatus.OK,
      message: 'room.unarchived.success',
      data: updatedMember
    }
  }

  async editMessage(messageId: string, content: string, userId: string): Promise<DataResultDto<any>> {

    const updatedMessage = await this.messageModel.findOneAndUpdate({
      _id: new Types.ObjectId(messageId),
      senderId: new Types.ObjectId(userId),
      deletedAt: null
    }, {
      $set: {
        content: content,
        editedAt: new Date()
      }
    }, {
      new: true
    });

    if (!updatedMessage) {
      throw new NotFoundException('message.not-found');
    }


    return {
      success: true,
      statusCode: HttpStatus.OK,
      message: 'message.edit.success',
      data: updatedMessage
    }
  }

  async deleteMessagesForMe(messageIds: string[], userId: string): Promise<DataResultDto<any>> {

    const hiddenLinks = messageIds.map(msgId => ({
      userId: new Types.ObjectId(userId),
      messageId: new Types.ObjectId(msgId),
    }));

    await this.hiddenMessageModel.insertMany(hiddenLinks, { ordered: false }).catch(err => {

      if (err.code !== 11000) throw err;
    });

    return {
      success: true,
      statusCode: HttpStatus.OK,
      message: 'messages.delete.success',
      data: {
        processedCount: hiddenLinks.length,
        messageIds: messageIds
      }
    };
  }

  async deleteMessagesForEveryone(messageIds: string[], userId: string): Promise<DataResultDto<any>> {
    const objectIds = messageIds.map(id => new Types.ObjectId(id));

    const messagesToDelete = await this.messageModel.find({
      _id: { $in: objectIds },
      senderId: new Types.ObjectId(userId),
      deletedAt: null,
    }).select('roomId');

    if (messagesToDelete.length === 0) {
      throw new NotFoundException('messages.not-found-or-unauthorized');
    }

    const result = await this.messageModel.updateMany({
      _id: { $in: messagesToDelete.map(m => m._id) }
    }, {
      $set: {
        deletedAt: new Date(),
        deletedBy: new Types.ObjectId(userId),
      }
    });

    const affectedRoomIds = [...new Set(messagesToDelete.map(m => m.roomId.toString()))];
    const deletedMessageIds = messagesToDelete.map(m => m._id);

    return {
      success: true,
      statusCode: HttpStatus.OK,
      message: 'messages.deleted.success',
      data: {
        deletedCount: result.modifiedCount,
        affectedRoomIds,
        deletedMessageIds,
      }
    };
  }

  async getUsersLastSeen(userIds: string[]): Promise<Record<string, string | null>> {
    if (!userIds || userIds.length === 0) return {};

    const keys = userIds.map((id) => `user:lastseen:${id}`);
    const values = await this.redis.mget(keys);

    const result: Record<string, string | null> = {};
    userIds.forEach((id, index) => {
      result[id] = values[index] || null;
    });

    return result;
  }

  async getRoomMediaList(
    data: {
      roomId: string;
      type?: string;
      page?: number;
      limit?: number;
    },
    context: Context,
  ): Promise<DataResultDto<any>> {
    const { roomId, type, page = 1, limit = 20 } = data;
    const skip = (page - 1) * limit;

    const normalizedRoomId = NormalizeObjectId.getObjectIdOrString(roomId);
    const normalizedUserId = NormalizeObjectId.getObjectIdOrString(context.sub);

    const memberShip = await this.memberModel
      .findOne({ roomId: normalizedRoomId, userId: normalizedUserId })
      .lean()
      .exec();

    if (!memberShip) {
      throw new ForbiddenException('access denied');
    }

    const hiddenMessages = await this.hiddenMessageModel
      .find({ userId: normalizedUserId, roomId: normalizedRoomId })
      .select('messageId')
      .lean()
      .exec();
    const hiddenMessageIds = hiddenMessages.map((h) => h.messageId);

    const initialMatch: Record<string, any> = {
      roomId: new Types.ObjectId(roomId),
      deletedAt: null,
      'media.0': { $exists: true },
    };

    if (hiddenMessageIds.length > 0) {
      initialMatch._id = { $nin: hiddenMessageIds };
    }

    if (memberShip?.clearedAt) {
      initialMatch.createdAt = { $gt: memberShip.clearedAt };
    }

    if (type) {
      initialMatch['media.type'] = type;
    }

    const pipeline: any[] = [
      { $match: initialMatch },
      { $unwind: '$media' },
    ];

    if (type) {
      pipeline.push({
        $match: { 'media.type': type },
      });
    }

    pipeline.push(
      { $sort: { createdAt: -1 } },
      {
        $facet: {
          items: [
            { $skip: skip },
            { $limit: limit },
            {
              $project: {
                _id: 0,
                messageId: '$_id',
                roomId: '$roomId',
                senderId: '$senderId',
                createdAt: '$createdAt',
                mediaId: '$media.mediaId',
                url: '$media.url',
                thumbnailUrl: '$media.thumbnailUrl',
                type: '$media.type',
              },
            },
          ],
          totalCount: [{ $count: 'count' }],
        },
      },
    );

    const [result] = await this.messageModel.aggregate(pipeline).exec();
    const items = result?.items || [];
    const total = result?.totalCount?.[0]?.count || 0;

    let enrichedItems = items;

    if (items.length > 0) {
      const mediaIds = items.map((item: any) => item.mediaId.toString());

      try {
        
        const mediaResponse = await firstValueFrom(
          this.mediaClient.send<DataResultDto<any[]>>('media.fetch', { mediaIds }),
        );

        if (mediaResponse?.success && Array.isArray(mediaResponse.data)) {
          const mediaMap = new Map(
            mediaResponse.data.map((m) => [m._id.toString(), m]),
          );

          enrichedItems = items.map((item: any) => {
            const detail = mediaMap.get(item.mediaId.toString());
            return {
              ...item,
              originalName: detail?.originalName ?? null,
              fileName: detail?.fileName ?? null,
              mimeType: detail?.mimeType ?? null,
              size: detail?.size ?? null,
            };
          });
        }
      } catch (err) {
        console.error('Failed to fetch media details:', err);
      }
    }

    return {
      success: true,
      statusCode: HttpStatus.OK,
      message: 'room.media.fetch.success',
      data: {
        items: enrichedItems,
        meta: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        },
      },
    };
  }

}
