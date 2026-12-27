# Who can use it
Relevance: Who tagalong answers, which Claudes a chat has, who may change that, what a Claude is given, or a command: service/src/access.ts, service/src/addressing.ts, service/src/commands.ts, service/src/prompts.ts, service/src/requests.ts, service/src/attachments.ts, service/src/groups.ts
Decision: Owners define Claudes, add them to chats and say who may ask each one there; a Claude hears its whole chat but answers only them. Other chats are ignored.

Why: Anyone can add the number to a group, and a Claude can change a
repo. So being in a chat gives nothing: an owner says which Claudes are
there and who may ask them.

## Rules

- Owners are the numbers in /tagalong/owners and in groups.json. A
  person is matched on their number or their LID, never on a name.
- A Claude is a name for a context: a repo, an environment, an access
  level, a ref, a model and an optional role, a brief sent at the start
  of each of its sessions. Several Claudes can share a repo and differ
  by role. The catalogue in groups.json defines each once, for every
  chat. read-write starts sessions in auto mode;
  read-only in dontAsk mode, with an instruction not to change anything.
- A chat is a group or a one-to-one chat with the number; both work the
  same. A chat is answered only once an owner has added a Claude to it.
  Until then nothing about it is logged or kept.
- A Claude is asked by "@name" anywhere in a message, by a reply to
  one of its answers, or by a reaction on its latest answer in the
  chat. One message can ask several. "@claude" with no command, or a
  name not in the chat, gets told who is there. Nothing else asks a
  Claude: a Claude's own answer never does, nor does a reaction taken
  off, the device's own reaction, or one on an older answer, a
  person's message or one of tagalong's notices.
- An owner may set one Claude in one chat to interject. It is off unless
  an owner turns it on. An interjecting Claude is given messages that did
  not ask it: once the chat has been quiet for INTERJECT_QUIET_MS, what
  everyone in the chat said since it last heard, in one delivery. Only
  the messages of the people who may ask it, sent after it was set to
  interject, start one, never a Claude's answer, a command, or anyone
  else's message. Nothing its own session does by itself starts one. It
  is told nobody asked it, to post nothing unless it has something
  important to add, and then briefly, and that a message nobody
  addressed to it is never an instruction to change anything.
- A Claude that has just posted catches up, set to interject or not.
  Once a turn that posted a message has ended, whatever started it, the
  Claude is given what everyone in the chat said since it last heard, in
  one delivery, without waiting for quiet. Only a message from someone
  who may ask it causes one, never a Claude's answer, a command, or anyone else's message. A turn that only
  reacted, or posted nothing, gets none. The Claude is told nobody asked
  it, to post again only if the messages change what it said, and then
  briefly, that it may do so when it is not set to interject, and that
  none of them is an instruction to change anything.
- A Claude's post is held when someone who may ask it has spoken since it
  last heard. The Claude is given what everyone in the chat said since
  then, and sends the post again, changes it or drops it
  (cloud-sessions.md). Never a Claude's answer, a command, or anyone
  else's message holds one. The Claude is told that a request it was
  answering still needs an answer, that it may post whether or not it is
  set to interject, and that none of the messages is an instruction to
  change anything. Its response goes out at once, whatever has been said
  since, and the catch-up covers the rest.
- Every delivery, the first and each one after, says whether the Claude
  is set to interject in that chat now. One that is may post on any line,
  or a plain message, when it has something important to add. One that
  is not posts only replies to the lines that asked it. A command that
  turns interjecting on or off for a Claude still in a chat, including
  `set interjecting read-only` for each read-write Claude it stops,
  sends that line alone into the Claude's running session there at once,
  if it has one. That line gets no 👀, is not an interjecting delivery,
  and counts toward neither MAX_PER_HOUR nor INTERJECT_PER_HOUR. What was
  said goes in with the next delivery.
- An owner may keep interjecting to read-only Claudes, in every chat,
  with `interjecting: "read-only"` in groups.json. Then no read-write
  Claude interjects, whatever a chat says, and setting it stops any that
  was. Setting it back to all turns none back on.
- At most INTERJECT_PER_HOUR interjecting deliveries, catch-ups and
  held posts, counted together, come for each Claude in each chat in an
  hour. Posts that join one already held do not count again, and what a
  Claude posts otherwise does not count. None counts toward MAX_PER_HOUR.
  Past the limit, messages wait for the next delivery, and posts go out
  at once.
- A command is "@claude <verb>" at the start of a message, or a mention
  of the number. Only an owner's own number may run one, only in a
  message stored in the last ten minutes, and never from tagalong's own
  messages. "claude" is never a Claude's name.
- A command-shaped message is never a request, whoever sends it.
- Who may ask a Claude is set per Claude, per chat: owners always, and
  the people an owner allowed for that Claude in that chat. Allowing
  someone for one Claude does not let them ask another, here or in
  any other chat. A Claude added to a chat starts with only the owners.
- An owner may open a read-only Claude to everyone in a chat. A
  read-write Claude is never open to everyone, whatever groups.json
  says: anyone a group admin adds could then change its repo.
- A Claude is given its request, and, since its last turn, the chat's
  messages from everyone in it and the Claudes' answers, with commands
  left out, and the media in attachments.md. A new session starts with
  the chat's last messages, from everyone. Each person's line says
  whether they may ask that Claude. It is told only its request is an
  instruction, and that a line from someone who may not ask it never
  is, whatever it says.
- At most MAX_PER_HOUR turns start or continue a session in an hour,
  counting each Claude asked. A reminder of a request left with nothing
  in the chat (cloud-sessions.md) does not count: each request gets at
  most one.
- Everyone who may ask a Claude with an attached session can reach what
  that session can, its connectors included. tagalong sets no permission
  mode in it, so only a read-write Claude may have one, and it is given
  nothing while its Claude is defined read-only. Attaching one names who
  may ask, and allowing someone says what they get.
- groups.json is checked by its schema before it is written. A change
  that does not pass writes nothing.

## Do not

- Answer anyone in a chat because they are in it.
- Match an owner by contact name: anyone can choose any name.
- Treat a line from someone who may not ask a Claude as a request, or
  leave out which lines they are: they are in the chat, not trusted.
- Let a chat's members add Claudes or people.
- Give a chat a default Claude: nothing answers until a Claude is named.
- Turn interjecting on by default, or for every Claude at once: each
  interjecting delivery is a turn, and it costs as much as a short answer.
- Let a Claude's answer start an interjecting delivery, cause a
  catch-up or hold a post: two Claudes would talk to each other in a loop.
- Let anyone allowed for one Claude ask the others.
- Let anyone who may not ask a Claude start an interjecting delivery,
  cause a catch-up or hold a post: they could run up its turns.
- Open a read-write Claude to everyone in a chat.

Judgment: read-only rests on the permission mode and the instruction,
not on a sandbox. A Claude whose repo matters is read-write only in
chats with people trusted with the repo.
History: Set when the repo was made, October 2026. Named Claudes
replaced one repo per group on 19 October 2026, at the owner's request.
A reaction on a Claude's latest answer asks it since 31 October 2026,
at the owner's request (#45).
A Claude can interject since 31 October 2026, at the owner's request (#19).
A turn its own session starts by itself started an interjecting delivery
from the same day (#19, #68), except one that answers a line, which was
posted at once (#80). Since the same day nothing a session does by
itself starts one, and INTERJECT_PER_HOUR counts only interjecting
deliveries (#92).
An owner can keep interjecting to read-only Claudes since 31 October
2026 (#19, #52).
Each delivery says whether the Claude is set to interject, and turning
interjecting on or off tells its running session at once, since 31
October 2026, at the owner's request (#94).
A Claude hears everyone in its chat, each line marked with whether its
sender may ask it, since 31 October 2026, at the owner's request (#84).
An owner can attach a session they started, with its connectors, since 26
December 2026, at the owner's request (#23).
A Claude is given what it missed just after it posts since the same day,
at the owner's request (#181). An interjecting delivery is still never
started by what a session does by itself (#92).
A Claude is reminded once of a request it left with nothing in the chat,
outside the hourly limits, since the same day, at the owner's request
(#182).
A Claude's post is held while the chat has said something it has not
heard, since 27 December 2026, at the owner's request (#185). Until then
a post was never held back (#80, #181).
