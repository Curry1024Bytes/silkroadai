import { defineMessages } from '../index';

export const profileMessages = defineMessages(
    {
        heading: '个人信息',
        intro: '管理客户后台中显示的个人资料。',
        nickname: '昵称',
        nicknameHint: '设置后会显示在工作台问候语中，最多 64 个字符。',
        email: '登录邮箱',
        emailHint: '邮箱暂不支持在此修改。',
        save: '保存昵称',
        saving: '保存中…',
        saved: '昵称已保存。',
        failure: '未能保存昵称，请稍后重试。',
    },
    {
        heading: 'Personal information',
        intro: 'Manage the profile information shown in your customer portal.',
        nickname: 'Nickname',
        nicknameHint: 'Shown in your dashboard greeting. Up to 64 characters.',
        email: 'Sign-in email',
        emailHint: 'Your email cannot be changed here.',
        save: 'Save nickname',
        saving: 'Saving…',
        saved: 'Nickname saved.',
        failure: 'Could not save your nickname. Please try again later.',
    },
);
