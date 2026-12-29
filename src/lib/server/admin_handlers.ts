/**
 * Invite + admin handlers (REQUIREMENTS §7). Pure functions; +server.ts wraps them.
 */
import { error, json, parseJsonBody, requireAdmin, requireUser, passwordThrottle, recordPasswordFailure, clearPasswordFailures } from './api';
import { createSessionToken, sessionCookieHeader } from './sessions';
import {
	countAdmins,
	createUser,
	deleteUser,
	findByUsername,
	getUser,
	hashPassword,
	listUsers,
	setPasswordHash,
	setUserRole,
	toPublicUser,
	verifyPassword
} from './users';
import { createInvite, getInviteByToken, listInvites, redeemInvite, revokeInvite } from './invites';
import { db } from './db';
import { validDisplayName, validPassword, validUsername } from '$lib/domain/validation';
import { canRemoveOrDemoteAdmin } from '$lib/domain/permissions';

/* ---------- join (public, invite-token gated) ---------- */

class InviteAlreadyRedeemed extends Error {}

export async function joinHandler(request: Request): Promise<Response> {
	const body = await parseJsonBody(request);
	if (body === 'oversized') return error('request body too large', 413);
	if (!body || typeof body.token !== 'string') return error('invite token is required', 400);
	const token = body.token;

	const invite = getInviteByToken(token);
	if (!invite) return error('invalid invite link', 404);
	if (invite.used_by) return error('this invite link has already been used', 400);
	if (new Date(invite.expires_at) < new Date()) return error('this invite link has expired', 400);

	const { username, display_name, password } = body;
	if (!validUsername(username)) return error('username must be 3-32 chars: lowercase letters, digits, _ or .', 400);
	if (!validDisplayName(display_name)) return error('display name is required (1-64 chars)', 400);
	if (!validPassword(password)) return error('password must be at least 8 characters', 400);
	if (findByUsername(String(username))) return error('username is taken', 409);

	const passwordHash = await hashPassword(String(password)); // slow, touches no DB: keep it out of the transaction

	// Create + redeem in one transaction: the invite can never be redeemed twice, even
	// when two joins race (REQUIREMENTS §7: single-use invites).
	const claim = db().transaction(() => {
		const user = createUser({
			username: String(username),
			displayName: String(display_name).trim(),
			passwordHash,
			role: 'user' // invitees always start as regular users
		});
		if (!redeemInvite(token, user.id)) throw new InviteAlreadyRedeemed();
		return user;
	});

	try {
		const user = claim();
		return json(user, 201, { 'set-cookie': sessionCookieHeader(createSessionToken(user.id, 0)) }); // new user: token_version 0
	} catch (e) {
		if (e instanceof InviteAlreadyRedeemed) return error('this invite link has already been used', 400);
		// lost a username race (issue #31): the pre-check above ran before the
		// argon2 hash, so a concurrent join can win the UNIQUE insert. The
		// transaction rolled back — this invite is still valid for a retry.
		if ((e as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') return error('username is taken', 409);
		throw e;
	}
}

/* ---------- invites (admin) ---------- */

export async function createInviteHandler(request: Request): Promise<Response> {
	const r = requireAdmin(request);
	if (r.denied) return r.denied;
	return json(createInvite(r.user.id), 201);
}

export function invitesListHandler(request: Request): Response {
	const r = requireAdmin(request);
	if (r.denied) return r.denied;
	const now = new Date();
	const invites = listInvites().map((i) => ({
		id: i.id,
		token: i.token,
		expires_at: i.expires_at,
		used_at: i.used_at,
		expired: new Date(i.expires_at) < now
	}));
	return json({ invites });
}

export function revokeInviteHandler(request: Request, id: string): Response {
	const r = requireAdmin(request);
	if (r.denied) return r.denied;
	return revokeInvite(id) ? json({ ok: true }) : error('invite not found (used invites cannot be revoked)', 404);
}

/* ---------- users (admin) ---------- */

export function usersListHandler(request: Request): Response {
	const r = requireAdmin(request);
	if (r.denied) return r.denied;
	return json({ users: listUsers().map(toPublicUser) });
}

export async function setRoleHandler(request: Request, id: string): Promise<Response> {
	const r = requireAdmin(request);
	if (r.denied) return r.denied;
	const body = await parseJsonBody(request);
	if (body === 'oversized') return error('request body too large', 413);
	const role = body?.role;
	if (role !== 'admin' && role !== 'user') return error("role must be 'admin' or 'user'", 400);

	const target = getUser(id);
	if (!target) return error('user not found', 404);

	// last-admin guard (REQUIREMENTS §7): never leave the instance without an admin.
	// Check and write share one transaction (#25) and the rule lives in the domain
	// helper (#33), so a concurrent demote/delete can never slip between the two.
	const lastAdmin = db().transaction(() => {
		if (target.role === 'admin' && role === 'user' && !canRemoveOrDemoteAdmin(countAdmins())) return true;
		setUserRole(id, role);
		return false;
	})();
	if (lastAdmin) return error('cannot demote the last admin', 400);
	return json(toPublicUser(getUser(id)!));
}

export async function adminResetPasswordHandler(request: Request, id: string): Promise<Response> {
	const r = requireAdmin(request);
	if (r.denied) return r.denied;
	const body = await parseJsonBody(request);
	if (body === 'oversized') return error('request body too large', 413);
	if (!validPassword(body?.password)) return error('password must be at least 8 characters', 400);
	if (!getUser(id)) return error('user not found', 404);
	setPasswordHash(id, await hashPassword(String(body!.password)));
	return json({ ok: true });
}

export function deleteUserHandler(request: Request, id: string): Response {
	const r = requireAdmin(request);
	if (r.denied) return r.denied;
	if (r.user.id === id) return error('you cannot delete your own account', 400);

	const target = getUser(id);
	if (!target) return error('user not found', 404);

	// last-admin guard, same transaction pattern as setRoleHandler (#25/#33)
	const lastAdmin = db().transaction(() => {
		if (target.role === 'admin' && !canRemoveOrDemoteAdmin(countAdmins())) return true;
		deleteUser(id, r.user.id);
		return false;
	})();
	if (lastAdmin) return error('cannot delete the last admin', 400);
	return json({ ok: true });
}

/* ---------- self-service password change ---------- */

export async function changePasswordHandler(request: Request, clientAddress = ''): Promise<Response> {
	const r = requireUser(request);
	if (r.unauthorized) return r.unauthorized;
	const body = await parseJsonBody(request);
	if (body === 'oversized') return error('request body too large', 413);
	if (!body || typeof body.current_password !== 'string' || !validPassword(body.new_password)) {
		return error('current_password and new_password (≥8 chars) are required', 400);
	}
	const key = `pw|${r.user.id}|${clientAddress}`;
	const blocked = passwordThrottle(key);
	if (blocked) return blocked;
	const user = getUser(r.user.id)!;
	if (!(await verifyPassword(user.password_hash, body.current_password))) {
		recordPasswordFailure(key);
		return error('current password is incorrect', 403);
	}
	clearPasswordFailures(key);
	setPasswordHash(user.id, await hashPassword(String(body.new_password)));
	// token_version was bumped: other devices are logged out, this one gets a fresh cookie
	const fresh = getUser(user.id)!;
	return json({ ok: true }, 200, { 'set-cookie': sessionCookieHeader(createSessionToken(fresh.id, fresh.token_version)) });
}
