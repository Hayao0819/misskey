import { Brackets, SelectQueryBuilder } from 'typeorm';
import { User } from '@/models/entities/user.js';
import { Followings, UserProfiles } from '@/models/index.js';

export function generateFollowingRelationVisibilityQuery(q: SelectQueryBuilder<any>, list: 'followers' | 'following', me?: { id: User['id'] } | null): void {
	const alias = q.alias;
	const ownerColumn = list === 'followers' ? `${alias}.followeeId` : `${alias}.followerId`;
	const visibilityColumn = 'ownerProfile.ffVisibility';

	q.innerJoin(UserProfiles.metadata.targetName, 'ownerProfile', `ownerProfile.userId = ${ownerColumn}`);

	if (me == null) {
		q.andWhere(`${visibilityColumn} = 'public'`);
		return;
	}

	const meFollowingQuery = Followings.createQueryBuilder('meFollowing')
		.select('meFollowing.followeeId')
		.where('meFollowing.followerId = :meId');

	q.andWhere(new Brackets(qb => {
		qb
			.where(`${visibilityColumn} = 'public'`)
			.orWhere(`${ownerColumn} = :meId`)
			.orWhere(new Brackets(qb => {
				qb
					.where(`${visibilityColumn} = 'followers'`)
					.andWhere(`${ownerColumn} IN (${ meFollowingQuery.getQuery() })`);
			}));
	}));

	q.setParameters({ meId: me.id });
}
