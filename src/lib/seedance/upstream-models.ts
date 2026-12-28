/**
 * 上游模型名 → 对客模型名。必须与 new-api 渠道的模型重定向逐条互逆
 * (渠道里是 对客名 → 上游名);加模型时两处一起改。
 */
export const UPSTREAM_TO_CLIENT_MODEL: Readonly<Record<string, string>> = {
    'artsdance-2-5-pro-260801': 'doubao-seedance-2-5-260628',
    'artsdance-2-5-pro-261101': 'doubao-seedance-2-5-260628',
    'artsdance-2-0-pro-260801': 'doubao-seedance-2-0-260128',
    'artsdance-2-0-pro-261101': 'doubao-seedance-2-0-260128',
    'artsdance-2-0-fast-260801': 'doubao-seedance-2-0-fast-260128',
    'artsdance-2-0-mini-260801': 'doubao-seedance-2-0-mini-260615',
    // Flash: 渠道 model_mapping 把对客名映射到上游名,这里做逆映射。
    'artsdance-2-5-flash-261101': 'doubao-seedance-flash-261101',
};
