import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { User } from '../account/users.entity';
import { AiRequest } from '../ai/ai-requests.entity';
import { Question } from '../content/questions.entity';

/** 다른 요청에서 승인된 예비 문항을 배정한 기록. 검수와 출처의 유효성은 사용할 때 다시 확인한다. */
@Entity({ name: 'reserve_assignments', schema: 'review' })
@Index('reserve_assignments_request_id_idx', ['requestId'])
@Index('reserve_assignments_question_id_idx', ['questionId'])
export class ReserveAssignment {
  @PrimaryColumn({ name: 'user_id', type: 'uuid', primaryKeyConstraintName: 'reserve_assignments_pkey' })
  userId!: string;

  @ManyToOne(() => User, { nullable: false })
  @JoinColumn({ name: 'user_id', foreignKeyConstraintName: 'reserve_assignments_user_id_fkey' })
  user?: User;

  /** 배정 당시 검수된 버전만 연결한다. */
  @PrimaryColumn({ name: 'question_id', type: 'uuid', primaryKeyConstraintName: 'reserve_assignments_pkey' })
  questionId!: string;

  @ManyToOne(() => Question, { nullable: false })
  @JoinColumn({ name: 'question_id', foreignKeyConstraintName: 'reserve_assignments_question_id_fkey' })
  question?: Question;

  /** 수신자가 유사 문항을 추가 요청한 작업 ID. 원문 생성 작업은 문항에 그대로 남긴다. */
  @Column({ name: 'request_id', type: 'uuid' })
  requestId!: string;

  @ManyToOne(() => AiRequest, { nullable: false })
  @JoinColumn({ name: 'request_id', foreignKeyConstraintName: 'reserve_assignments_request_id_fkey' })
  request?: AiRequest;

  @Column({ name: 'assigned_at', type: 'timestamptz', default: () => 'now()' })
  assignedAt!: Date;
}
