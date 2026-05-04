import { Router, type IRouter } from "express";
import healthRouter from "./health";
import sessionsRouter from "./sessions";
import chatsRouter from "./chats";

const router: IRouter = Router();

router.use(healthRouter);
router.use(sessionsRouter);
router.use(chatsRouter);

export default router;
