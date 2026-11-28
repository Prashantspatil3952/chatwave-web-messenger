import 'dotenv/config'
import http from 'node:http'
import mongoose from 'mongoose'
import jwt from 'jsonwebtoken'
import { Server } from 'socket.io'
import app from './app.js'
import User from './models/User.js'
import Conversation from './models/Conversation.js'
import Message from './models/Message.js'
import { getAuthCookieName } from './utils/authToken.js'
import { isValidObjectId } from './utils/validateObjectId.js'

const httpServer = http.createServer(app)

const allowedOrigins = (process.env.CLIENT_URL || 'http://localhost:5173')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean)

const io = new Server(httpServer, {
  cors: {
    origin: allowedOrigins,
    credentials: true,
  },
})

const onlineSocketCounts = new Map()
const callSessions = new Map()
const callTimeouts = new Map()
const groupCallSessions = new Map()
const groupCallTimeouts = new Map()
const activeCallByUser = new Map()

io.isUserOnline = (userId) =>
  (onlineSocketCounts.get(String(userId)) || 0) > 0

function readCookie(cookieHeader, cookieName) {
  if (typeof cookieHeader !== 'string') return null

  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=')
    if (separator < 0) continue

    if (part.slice(0, separator).trim() !== cookieName) continue

    const value = part.slice(separator + 1).trim()

    try {
      return decodeURIComponent(value)
    } catch {
      return value
    }
  }

  return null
}

function emitMessageStatus(conversation, message) {
  let targets = io.to(`conversation:${conversation._id}`)

  for (const participantId of conversation.participants) {
    targets = targets.to(`user:${participantId}`)
  }

  targets.emit('message:status', {
    conversationId: String(conversation._id),
    messageId: String(message._id),
    deliveredTo: (message.deliveredTo || []).map(String),
    readBy: (message.readBy || []).map(String),
  })
}

async function getConversationContacts(userId) {
  const conversations = await Conversation.find({
    participants: userId,
  })
    .select('participants')
    .lean()

  const contacts = new Set()

  for (const conversation of conversations) {
    for (const participantId of conversation.participants || []) {
      const id = String(participantId)

      if (id !== String(userId)) {
        contacts.add(id)
      }
    }
  }

  return contacts
}

async function notifyContactsPresence(
  userId,
  online,
  lastSeenAt = null,
) {
  try {
    const contacts = await getConversationContacts(userId)

    for (const contactId of contacts) {
      io.to(`user:${contactId}`).emit('presence:update', {
        userId: String(userId),
        online,
        lastSeenAt,
      })
    }
  } catch (error) {
    console.error('Could not notify presence:', error.message)
  }
}

async function sendInitialPresence(socket, userId) {
  try {
    const contacts = await getConversationContacts(userId)

    for (const contactId of contacts) {
      const user = await User.findById(contactId)
        .select('lastSeenAt')
        .lean()

      socket.emit('presence:update', {
        userId: contactId,
        online: io.isUserOnline(contactId),
        lastSeenAt: user?.lastSeenAt || null,
      })
    }
  } catch (error) {
    console.error('Could not load initial presence:', error.message)
  }
}

function clearCall(callId) {
  const session = callSessions.get(callId)

  if (!session) return null

  callSessions.delete(callId)

  const timeout = callTimeouts.get(callId)

  if (timeout) {
    clearTimeout(timeout)
  }

  callTimeouts.delete(callId)

  if (activeCallByUser.get(session.callerId) === callId) {
    activeCallByUser.delete(session.callerId)
  }

  if (activeCallByUser.get(session.calleeId) === callId) {
    activeCallByUser.delete(session.calleeId)
  }

  return session
}

function sendCallEnded(callId, fromUserId, reason = 'ended') {
  const session = callSessions.get(callId)

  if (!session) return

  const fromId = String(fromUserId)
  const peerId =
    fromId === session.callerId
      ? session.calleeId
      : session.callerId

  io.to(`user:${peerId}`).emit('call:ended', {
    callId,
    fromUserId: fromId,
    reason,
  })

  clearCall(callId)
}


function publicCallUser(user) {
  if (!user) return null

  return {
    id: String(user._id || user.id),
    displayName: user.displayName || 'ChatWave user',
    userId: user.userId || '',
    avatarUrl: user.avatarUrl || '',
  }
}

function getGroupMemberList(session) {
  return [...session.members.values()].map((member) => ({
    ...publicCallUser(member.user),
    status: member.status,
    role: member.role || 'participant',
  }))
}

function emitGroupStatus(session, userId, status, reason = '') {
  const payload = {
    callId: session.callId,
    userId: String(userId),
    status,
    reason,
    participants: getGroupMemberList(session),
  }

  for (const member of session.members.values()) {
    if (member.status === 'joined') {
      io.to(`user:${member.userId}`).emit(
        'call:group:participant-status',
        payload,
      )
    }
  }
}

function clearGroupCall(callId, reason = 'ended', endedByUserId = '') {
  const session = groupCallSessions.get(callId)

  if (!session) return null

  groupCallSessions.delete(callId)

  const timeout = groupCallTimeouts.get(callId)

  if (timeout) clearTimeout(timeout)
  groupCallTimeouts.delete(callId)

  for (const member of session.members.values()) {
    if (activeCallByUser.get(member.userId) === callId) {
      activeCallByUser.delete(member.userId)
    }

    io.to(`user:${member.userId}`).emit('call:group:ended', {
      callId,
      reason,
      endedByUserId: String(endedByUserId || ''),
    })
  }

  return session
}

function removeGroupCallMember(
  callId,
  userId,
  reason = 'left',
  { notify = true } = {},
) {
  const session = groupCallSessions.get(callId)

  if (!session) return null

  const id = String(userId)
  const member = session.members.get(id)

  if (!member) return null

  if (member.role === 'host') {
    return clearGroupCall(callId, reason, id)
  }

  session.members.delete(id)

  if (activeCallByUser.get(id) === callId) {
    activeCallByUser.delete(id)
  }

  if (notify) {
    for (const participant of session.members.values()) {
      if (participant.status === 'joined') {
        io.to(`user:${participant.userId}`).emit(
          'call:group:peer-left',
          {
            callId,
            userId: id,
            reason,
          },
        )
      }
    }
  }

  emitGroupStatus(session, id, 'left', reason)

  return session
}

function relayGroupCallSignal(socket, payload, eventName, fieldName) {
  const callId = payload?.callId
  const session =
    typeof callId === 'string'
      ? groupCallSessions.get(callId)
      : null

  if (!session) return

  const fromId = String(socket.data.userId)
  const sender = session.members.get(fromId)
  const toId =
    typeof payload.toUserId === 'string'
      ? payload.toUserId
      : ''
  const receiver = session.members.get(toId)

  if (
    !sender ||
    sender.status !== 'joined' ||
    sender.socketId !== socket.id ||
    !receiver ||
    receiver.status !== 'joined' ||
    !receiver.socketId
  ) {
    return
  }

  const signal = payload[fieldName]

  if (!signal || typeof signal !== 'object') return

  if (fieldName === 'offer' || fieldName === 'answer') {
    if (
      !['offer', 'answer'].includes(signal.type) ||
      typeof signal.sdp !== 'string' ||
      signal.sdp.length > 250000
    ) {
      return
    }
  } else if (
    typeof signal.candidate !== 'string' ||
    signal.candidate.length > 8192
  ) {
    return
  }

  io.to(receiver.socketId).emit(eventName, {
    callId,
    fromUserId: fromId,
    fromUser: publicCallUser(sender.user),
    [fieldName]: signal,
  })
}

function relayCallSignal(socket, payload, eventName, fieldName) {
  const callId = payload?.callId

  const session =
    typeof callId === 'string'
      ? callSessions.get(callId)
      : null

  if (!session || !session.accepted) return

  const userId = String(socket.data.userId)
  let peerId = null

  if (
    userId === session.callerId &&
    session.callerSocketId === socket.id
  ) {
    peerId = session.calleeId
  } else if (
    userId === session.calleeId &&
    session.calleeSocketId === socket.id
  ) {
    peerId = session.callerId
  }

  if (!peerId) return

  const signal = payload[fieldName]

  if (!signal || typeof signal !== 'object') return

  if (fieldName === 'offer' || fieldName === 'answer') {
    if (
      !['offer', 'answer'].includes(signal.type) ||
      typeof signal.sdp !== 'string' ||
      signal.sdp.length > 250000
    ) {
      return
    }
  } else if (
    typeof signal.candidate !== 'string' ||
    signal.candidate.length > 8192
  ) {
    return
  }

  io.to(`user:${peerId}`).emit(eventName, {
    callId,
    fromUserId: userId,
    [fieldName]: signal,
  })
}

io.use(async (socket, next) => {
  try {
    const secret = process.env.JWT_SECRET

    if (!secret) {
      return next(
        new Error('Server authentication is not configured.'),
      )
    }

    const token = readCookie(
      socket.handshake.headers.cookie,
      getAuthCookieName(),
    )

    if (!token) {
      return next(new Error('Please log in to continue.'))
    }

    const payload = jwt.verify(token, secret, {
      issuer: 'chatwave',
      audience: 'chatwave-web',
    })

    if (!payload.sub) {
      return next(new Error('Your session is invalid.'))
    }

    const user = await User.findById(payload.sub).select('_id userId')

    if (!user) {
      return next(new Error('Your account could not be found.'))
    }

    socket.data.userId = String(user._id)

    return next()
  } catch {
    return next(
      new Error(
        'Your session is invalid or expired. Please log in again.',
      ),
    )
  }
})

io.on('connection', (socket) => {
  const userId = String(socket.data.userId)
  const currentCount = onlineSocketCounts.get(userId) || 0

  onlineSocketCounts.set(userId, currentCount + 1)
  socket.join(`user:${userId}`)

  if (currentCount === 0) {
    void notifyContactsPresence(userId, true)
  }

  void sendInitialPresence(socket, userId)

  socket.on('conversation:join', async (payload = {}) => {
    try {
      const conversationId = payload.conversationId

      if (!isValidObjectId(conversationId)) return

      const conversation = await Conversation.findOne({
        _id: conversationId,
        participants: userId,
      }).select('_id')

      if (!conversation) return

      for (const room of socket.rooms) {
        if (room.startsWith('conversation:')) {
          socket.leave(room)
        }
      }

      socket.join(`conversation:${conversationId}`)
    } catch (error) {
      console.error('Could not join conversation room:', error.message)
    }
  })

  socket.on('conversation:leave', (payload = {}) => {
    const conversationId = payload.conversationId

    if (isValidObjectId(conversationId)) {
      socket.leave(`conversation:${conversationId}`)
    }
  })

  socket.on('message:delivered', async (payload = {}) => {
    try {
      const { conversationId, messageId } = payload

      if (
        !isValidObjectId(conversationId) ||
        !isValidObjectId(messageId)
      ) {
        return
      }

      const conversation = await Conversation.findOne({
        _id: conversationId,
        participants: userId,
      }).select('_id participants')

      if (!conversation) return

      const updated = await Message.updateOne(
        {
          _id: messageId,
          conversation: conversationId,
          sender: { $ne: userId },
          deletedAt: null,
          deliveredTo: { $ne: userId },
        },
        {
          $addToSet: { deliveredTo: userId },
        },
      )

      if (!updated.modifiedCount) return

      const message = await Message.findById(messageId).select(
        '_id deliveredTo readBy',
      )

      if (message) {
        emitMessageStatus(conversation, message)
      }
    } catch (error) {
      console.error(
        'Could not update message delivery status:',
        error.message,
      )
    }
  })

  socket.on('conversation:seen', async (payload = {}) => {
    try {
      const conversationId = payload.conversationId

      if (!isValidObjectId(conversationId)) return

      const conversation = await Conversation.findOne({
        _id: conversationId,
        participants: userId,
      }).select('_id participants userSettings')

      if (!conversation) return

      const settings = (conversation.userSettings || []).find(
        (item) => String(item.user) === userId,
      )

      const query = {
        conversation: conversationId,
        sender: { $ne: userId },
        deletedAt: null,
        $or: [
          { readBy: { $ne: userId } },
          { deliveredTo: { $ne: userId } },
        ],
      }

      if (settings?.clearedAt) {
        query.createdAt = { $gt: settings.clearedAt }
      }

      const incoming = await Message.find(query).select('_id')

      if (!incoming.length) return

      const ids = incoming.map((message) => message._id)

      await Message.updateMany(
        { _id: { $in: ids } },
        {
          $addToSet: {
            deliveredTo: userId,
            readBy: userId,
          },
        },
      )

      const updatedMessages = await Message.find({
        _id: { $in: ids },
      }).select('_id deliveredTo readBy')

      for (const message of updatedMessages) {
        emitMessageStatus(conversation, message)
      }

      for (const participantId of conversation.participants) {
        if (String(participantId) !== userId) {
          io.to(`user:${participantId}`).emit('conversation:read', {
            conversationId: String(conversationId),
            readByUserId: userId,
          })
        }
      }
    } catch (error) {
      console.error('Could not update seen status:', error.message)
    }
  })

  socket.on('call:group:start', async (payload = {}) => {
    const callId =
      typeof payload.callId === 'string' ? payload.callId : ''
    const mode = payload.mode === 'video' ? 'video' : 'audio'
    const rawIds = Array.isArray(payload.participantIds)
      ? payload.participantIds
      : []
    const inviteeIds = [...new Set(rawIds.map((id) => String(id)))]

    if (
      !/^[\w-]{8,100}$/.test(callId) ||
      inviteeIds.length < 1 ||
      inviteeIds.length > 3 ||
      inviteeIds.some((id) => !isValidObjectId(id) || id === userId)
    ) {
      socket.emit('call:error', {
        callId,
        message: 'Choose between one and three valid contacts for a group call.',
      })
      return
    }

    if (activeCallByUser.has(userId)) {
      socket.emit('call:error', {
        callId,
        message: 'Finish your current call before starting another one.',
      })
      return
    }

    if (groupCallSessions.has(callId) || callSessions.has(callId)) {
      socket.emit('call:error', {
        callId,
        message: 'This call identifier is already in use.',
      })
      return
    }

    try {
      const relationChecks = await Promise.all(
        inviteeIds.map((participantId) =>
          Conversation.exists({
            isGroup: { $ne: true },
            participants: { $all: [userId, participantId] },
            $expr: {
              $eq: [{ $size: '$participants' }, 2],
            },
          }),
        ),
      )

      if (relationChecks.some((exists) => !exists)) {
        socket.emit('call:error', {
          callId,
          message:
            'You can only invite people you already have a direct ChatWave conversation with.',
        })
        return
      }

      const users = await User.find({
        _id: { $in: inviteeIds },
      }).select('_id displayName userId avatarUrl')

      if (users.length !== inviteeIds.length) {
        socket.emit('call:error', {
          callId,
          message: 'One or more selected contacts could not be found.',
        })
        return
      }

      if (activeCallByUser.has(userId)) {
        socket.emit('call:error', {
          callId,
          message: 'Finish your current call before starting another one.',
        })
        return
      }

      const caller = await User.findById(userId).select(
        '_id displayName userId avatarUrl',
      )

      if (!caller) {
        socket.emit('call:error', {
          callId,
          message: 'Your account could not be found.',
        })
        return
      }

      const unavailable = []
      const invitees = users.filter((user) => {
        const id = String(user._id)

        if (!io.isUserOnline(id)) {
          unavailable.push({
            ...publicCallUser(user),
            status: 'offline',
          })
          return false
        }

        if (activeCallByUser.has(id)) {
          unavailable.push({
            ...publicCallUser(user),
            status: 'busy',
          })
          return false
        }

        return true
      })

      if (!invitees.length) {
        socket.emit('call:error', {
          callId,
          message: 'All selected contacts are offline or already in a call.',
        })
        return
      }

      const members = new Map()
      members.set(userId, {
        userId,
        user: caller,
        socketId: socket.id,
        status: 'joined',
        role: 'host',
      })

      for (const invitee of invitees) {
        const id = String(invitee._id)
        members.set(id, {
          userId: id,
          user: invitee,
          socketId: null,
          status: 'invited',
          role: 'participant',
        })
      }

      const session = {
        callId,
        hostId: userId,
        mode,
        conversationId:
          typeof payload.conversationId === 'string'
            ? payload.conversationId
            : '',
        members,
        createdAt: Date.now(),
      }

      groupCallSessions.set(callId, session)
      activeCallByUser.set(userId, callId)

      for (const invitee of invitees) {
        const id = String(invitee._id)
        activeCallByUser.set(id, callId)

        io.to(`user:${id}`).emit('call:group:incoming', {
          callId,
          conversationId: session.conversationId,
          mode,
          caller: publicCallUser(caller),
          participants: [
            {
              ...publicCallUser(caller),
              status: 'joined',
              role: 'host',
            },
          ],
          invitedCount: invitees.length,
        })
      }

      socket.emit('call:group:started', {
        callId,
        mode,
        participants: getGroupMemberList(session),
        unavailable,
      })

      const timeout = setTimeout(() => {
        const pending = groupCallSessions.get(callId)

        if (!pending) return

        const waiting = [...pending.members.values()].filter(
          (member) => member.status === 'invited',
        )

        for (const member of waiting) {
          pending.members.delete(member.userId)

          if (activeCallByUser.get(member.userId) === callId) {
            activeCallByUser.delete(member.userId)
          }

          io.to(`user:${member.userId}`).emit('call:group:ended', {
            callId,
            reason: 'missed',
            endedByUserId: userId,
          })

          emitGroupStatus(pending, member.userId, 'missed')
        }

        const joined = [...pending.members.values()].filter(
          (member) => member.status === 'joined',
        )

        if (joined.length <= 1) {
          clearGroupCall(callId, 'unanswered', userId)
        }
      }, 45000)

      groupCallTimeouts.set(callId, timeout)
    } catch (error) {
      console.error('Could not start group call:', error.message)

      socket.emit('call:error', {
        callId,
        message: 'Could not start this group call.',
      })
    }
  })

  socket.on('call:group:accept', (payload = {}) => {
    const callId = payload.callId
    const session =
      typeof callId === 'string'
        ? groupCallSessions.get(callId)
        : null
    const member = session?.members.get(userId)

    if (
      !session ||
      !member ||
      member.status !== 'invited' ||
      activeCallByUser.get(userId) !== callId
    ) {
      socket.emit('call:group:ended', {
        callId,
        reason: 'unavailable',
      })
      return
    }

    member.status = 'joined'
    member.socketId = socket.id

    const existingParticipants = [...session.members.values()]
      .filter(
        (participant) =>
          participant.status === 'joined' &&
          participant.userId !== userId,
      )
      .map((participant) => publicCallUser(participant.user))

    socket.emit('call:group:joined', {
      callId,
      mode: session.mode,
      hostId: session.hostId,
      participants: existingParticipants,
    })

    for (const participant of session.members.values()) {
      if (
        participant.status === 'joined' &&
        participant.userId !== userId
      ) {
        io.to(`user:${participant.userId}`).emit(
          'call:group:peer-joined',
          {
            callId,
            user: publicCallUser(member.user),
          },
        )
      }
    }

    emitGroupStatus(session, userId, 'joined')

    const stillInvited = [...session.members.values()].some(
      (participant) => participant.status === 'invited',
    )

    if (!stillInvited) {
      const timeout = groupCallTimeouts.get(callId)
      if (timeout) clearTimeout(timeout)
      groupCallTimeouts.delete(callId)
    }
  })

  socket.on('call:group:reject', (payload = {}) => {
    const callId = payload.callId
    const session =
      typeof callId === 'string'
        ? groupCallSessions.get(callId)
        : null
    const member = session?.members.get(userId)

    if (!session || !member || member.status !== 'invited') return

    session.members.delete(userId)

    if (activeCallByUser.get(userId) === callId) {
      activeCallByUser.delete(userId)
    }

    io.to(`user:${userId}`).emit('call:group:ended', {
      callId,
      reason: 'rejected',
    })

    emitGroupStatus(session, userId, 'declined')

    const pendingOrJoined = [...session.members.values()].filter(
      (participant) =>
        participant.userId !== session.hostId &&
        ['invited', 'joined'].includes(participant.status),
    )

    if (!pendingOrJoined.length) {
      clearGroupCall(callId, 'declined', userId)
    }
  })

  socket.on('call:group:offer', (payload = {}) => {
    relayGroupCallSignal(
      socket,
      payload,
      'call:group:offer',
      'offer',
    )
  })

  socket.on('call:group:answer', (payload = {}) => {
    relayGroupCallSignal(
      socket,
      payload,
      'call:group:answer',
      'answer',
    )
  })

  socket.on('call:group:ice-candidate', (payload = {}) => {
    relayGroupCallSignal(
      socket,
      payload,
      'call:group:ice-candidate',
      'candidate',
    )
  })

  socket.on('call:group:leave', (payload = {}) => {
    const callId = payload.callId
    const session =
      typeof callId === 'string'
        ? groupCallSessions.get(callId)
        : null

    if (!session || !session.members.has(userId)) return

    removeGroupCallMember(callId, userId, 'left')
  })

  socket.on('call:group:end', (payload = {}) => {
    const callId = payload.callId
    const session =
      typeof callId === 'string'
        ? groupCallSessions.get(callId)
        : null

    if (
      !session ||
      session.hostId !== userId ||
      session.members.get(userId)?.socketId !== socket.id
    ) {
      return
    }

    clearGroupCall(callId, 'ended', userId)
  })

  socket.on('call:invite', async (payload = {}) => {
    try {
      const conversationId = payload.conversationId
      const callId =
        typeof payload.callId === 'string'
          ? payload.callId
          : ''
      const mode = payload.mode === 'video' ? 'video' : 'audio'

      if (
        !isValidObjectId(conversationId) ||
        !/^[\w-]{8,100}$/.test(callId)
      ) {
        socket.emit('call:error', {
          callId,
          message: 'Invalid call request.',
        })
        return
      }

      if (activeCallByUser.has(userId)) {
        socket.emit('call:busy', {
          callId,
          message: 'You are already in a call.',
        })
        return
      }

      const conversation = await Conversation.findOne({
        _id: conversationId,
        participants: userId,
        isGroup: false,
      }).select('_id participants')

      if (!conversation) {
        socket.emit('call:error', {
          callId,
          message: 'Calls are available only in direct conversations.',
        })
        return
      }

      const calleeId = conversation.participants
        .map(String)
        .find((id) => id !== userId)

      if (!calleeId || !io.isUserOnline(calleeId)) {
        socket.emit('call:unavailable', {
          callId,
          message: 'This user is currently offline.',
        })
        return
      }

      if (activeCallByUser.has(calleeId)) {
        socket.emit('call:busy', {
          callId,
          message: 'This user is already in a call.',
        })
        return
      }

      if (callSessions.has(callId)) {
        socket.emit('call:error', {
          callId,
          message: 'Call identifier already exists.',
        })
        return
      }

      const caller = await User.findById(userId).select(
        'displayName userId avatarUrl',
      )

      const session = {
        callId,
        conversationId: String(conversation._id),
        callerId: userId,
        calleeId,
        callerSocketId: socket.id,
        calleeSocketId: null,
        mode,
        createdAt: Date.now(),
        accepted: false,
      }

      callSessions.set(callId, session)
      activeCallByUser.set(userId, callId)
      activeCallByUser.set(calleeId, callId)

      const timeout = setTimeout(() => {
        const pending = callSessions.get(callId)

        if (!pending || pending.accepted) return

        io.to(`user:${pending.callerId}`).emit('call:ended', {
          callId,
          reason: 'unanswered',
        })

        io.to(`user:${pending.calleeId}`).emit('call:ended', {
          callId,
          reason: 'missed',
        })

        clearCall(callId)
      }, 45000)

      callTimeouts.set(callId, timeout)

      socket.emit('call:ringing', { callId, mode })

      io.to(`user:${calleeId}`).emit('call:incoming', {
        callId,
        conversationId: session.conversationId,
        mode,
        caller: caller
          ? {
              id: String(caller._id),
              displayName: caller.displayName,
              userId: caller.userId,
              avatarUrl: caller.avatarUrl,
            }
          : {
              id: userId,
              displayName: 'ChatWave user',
              userId: '',
            },
      })
    } catch (error) {
      console.error('Could not start call:', error.message)

      socket.emit('call:error', {
        callId: payload.callId,
        message: 'Could not start this call.',
      })
    }
  })

  socket.on('call:accept', (payload = {}) => {
    const session = callSessions.get(payload.callId)

    if (
      !session ||
      session.calleeId !== userId ||
      session.accepted
    ) {
      return
    }

    session.calleeSocketId = socket.id
    session.accepted = true

    const timeout = callTimeouts.get(session.callId)

    if (timeout) {
      clearTimeout(timeout)
    }

    callTimeouts.delete(session.callId)

    io.to(`user:${session.callerId}`).emit('call:accepted', {
      callId: session.callId,
      mode: session.mode,
    })

    // Corrected template literal: the closing brace is required here.
    io.to(`user:${session.calleeId}`)
      .except(socket.id)
      .emit('call:answered-elsewhere', {
        callId: session.callId,
      })
  })

  socket.on('call:reject', (payload = {}) => {
    const session = callSessions.get(payload.callId)

    if (
      !session ||
      ![session.callerId, session.calleeId].includes(userId)
    ) {
      return
    }

    const peerId =
      userId === session.callerId
        ? session.calleeId
        : session.callerId

    io.to(`user:${peerId}`).emit('call:rejected', {
      callId: session.callId,
      reason:
        typeof payload.reason === 'string'
          ? payload.reason.slice(0, 80)
          : 'rejected',
    })

    clearCall(session.callId)
  })

  socket.on('call:offer', (payload = {}) => {
    relayCallSignal(socket, payload, 'call:offer', 'offer')
  })

  socket.on('call:answer', (payload = {}) => {
    relayCallSignal(socket, payload, 'call:answer', 'answer')
  })

  socket.on('call:ice-candidate', (payload = {}) => {
    relayCallSignal(
      socket,
      payload,
      'call:ice-candidate',
      'candidate',
    )
  })

  socket.on('call:end', (payload = {}) => {
    const callId = payload.callId
    const session =
      typeof callId === 'string'
        ? callSessions.get(callId)
        : null

    if (
      !session ||
      ![session.callerId, session.calleeId].includes(userId)
    ) {
      return
    }

    sendCallEnded(callId, userId, 'ended')
  })

  socket.on('disconnect', async () => {
    const activeCallId = activeCallByUser.get(userId)
    const groupSession = activeCallId
      ? groupCallSessions.get(activeCallId)
      : null

    if (
      groupSession &&
      groupSession.members.get(userId)?.socketId === socket.id
    ) {
      removeGroupCallMember(
        activeCallId,
        userId,
        'connection-lost',
      )
    } else {
      const session = activeCallId
        ? callSessions.get(activeCallId)
        : null

      if (
        session &&
        (
          session.callerSocketId === socket.id ||
          session.calleeSocketId === socket.id
        )
      ) {
        sendCallEnded(activeCallId, userId, 'connection-lost')
      }
    }

    const remaining = Math.max(
      0,
      (onlineSocketCounts.get(userId) || 1) - 1,
    )

    if (remaining > 0) {
      onlineSocketCounts.set(userId, remaining)
      return
    }

    onlineSocketCounts.delete(userId)

    const lastSeenAt = new Date()

    try {
      await User.updateOne(
        { _id: userId },
        { $set: { lastSeenAt } },
      )
    } catch (error) {
      console.error('Could not update last-seen time:', error.message)
    }

    void notifyContactsPresence(userId, false, lastSeenAt)
  })
})

app.set('io', io)

const port = Number(process.env.PORT) || 5000

async function repairObsoleteConversationIndexes() {
  const indexes = await Conversation.collection.indexes()

  for (const index of indexes) {
    const fields = Object.keys(index.key || {})
    const obsolete =
      fields.length === 1 && fields[0] === 'participants'

    if (index.name !== '_id_' && index.unique && obsolete) {
      console.warn(
        `Removing obsolete unique conversation index: ${index.name}`,
      )

      await Conversation.collection.dropIndex(index.name)
    }
  }

  await Conversation.createIndexes()
}

async function startServer() {
  try {
    if (!process.env.MONGODB_URI) {
      throw new Error('MONGODB_URI is missing from backend/.env')
    }

    if (!process.env.JWT_SECRET) {
      throw new Error('JWT_SECRET is missing from backend/.env')
    }

    await mongoose.connect(process.env.MONGODB_URI, {
      maxPoolSize: 10,
      minPoolSize: 1,
      serverSelectionTimeoutMS: 10000,
    })

    console.log('MongoDB connected')

    await Conversation.init()
    await repairObsoleteConversationIndexes()
    await Message.init()

    httpServer.listen(port, '0.0.0.0', () => {
      console.log(`ChatWave API running on port ${port}`)
    })
  } catch (error) {
    console.error('Failed to start ChatWave:', error.message)
    process.exit(1)
  }
}

async function shutdown(signal) {
  console.log(`${signal} received. Shutting down ChatWave...`)
  httpServer.close()

  try {
    await mongoose.disconnect()
  } catch (error) {
    console.error('Error disconnecting MongoDB:', error.message)
  }

  process.exit(0)
}

process.once('SIGINT', () => shutdown('SIGINT'))
process.once('SIGTERM', () => shutdown('SIGTERM'))

startServer()