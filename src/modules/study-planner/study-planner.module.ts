import { Module } from '@nestjs/common';
import { StudyPlannerController, SyllabusController } from './study-planner.controller';
import { StudyPlannerService } from './study-planner.service';

@Module({ controllers: [StudyPlannerController, SyllabusController], providers: [StudyPlannerService] })
export class StudyPlannerModule {}
