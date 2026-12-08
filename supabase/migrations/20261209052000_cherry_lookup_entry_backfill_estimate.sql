-- Estimated entry source for lookups made before the start page recorded one (owner, 2026-12-09).
-- 20261209044000 began storing entry_source on new lookups; the 74 lookups from 12-08 19:11 to 12-09 02:44 have none.
-- No visit referrer, utm or page URL was kept anywhere for them, so only ad vs not-ad can be estimated, for 39 of 74:
-- * 7 member lookups: the ad arm on the member's first visit (cherry_members.variant).
-- * 32 visitor lookups: exactly one device opened the start page in the 30 s before the lookup (Amplitude
--   cherry_page_viewed); that device's landing events carried ad arm v=ex/crush, or none (not an ad).
-- The other 35 (several devices at once, or no start-page view) stay unrecorded. Estimated values say so:
-- meta_ad rows carry '<arm>:추정' (console: '메타 광고 · 전남친 (추정)'); not-ad rows keep entry_source null, because the
-- channel is unknown, and carry the detail '광고 아님 (추정 · 세부 경로 미기록)', which the console shows when there is no source.
-- meta_ad crush:추정: 3, meta_ad ex:추정: 13, null 광고 아님 (추정 · 세부 경로 미기록): 23
-- Only rows still without any entry are touched.
set local lock_timeout = '5s';
set local statement_timeout = '1min';

update public.cherry_target_checks c
set entry_source = v.entry_source, entry_detail = v.entry_detail
from (values
    ('3ca5b0b1-3716-4561-8e62-ff6d5f3b0ba7'::uuid, null, '광고 아님 (추정 · 세부 경로 미기록)'),
    ('dcdf559d-769a-445e-97d5-c249fd0096a7'::uuid, null, '광고 아님 (추정 · 세부 경로 미기록)'),
    ('64db1d7b-ff1b-48a0-8642-73ee43f830fc'::uuid, null, '광고 아님 (추정 · 세부 경로 미기록)'),
    ('0ad5501c-3603-4824-989b-5841b7bf60aa'::uuid, null, '광고 아님 (추정 · 세부 경로 미기록)'),
    ('4203abe2-c07e-490c-a85a-f6852342bf21'::uuid, null, '광고 아님 (추정 · 세부 경로 미기록)'),
    ('32f9e314-2f1f-4321-9fe7-03cd9f715405'::uuid, null, '광고 아님 (추정 · 세부 경로 미기록)'),
    ('30d38559-c34c-444a-9073-9bd7d81eb341'::uuid, null, '광고 아님 (추정 · 세부 경로 미기록)'),
    ('e84d96c7-a9e0-47b6-9cb2-4174093e2ba2'::uuid, null, '광고 아님 (추정 · 세부 경로 미기록)'),
    ('48eb109e-ef00-4704-9975-3503b3fec218'::uuid, null, '광고 아님 (추정 · 세부 경로 미기록)'),
    ('fcf8e1cd-a892-42a2-8e60-c82dca278778'::uuid, null, '광고 아님 (추정 · 세부 경로 미기록)'),
    ('8a82b8db-76f6-4237-9c84-dc5e76dc186f'::uuid, null, '광고 아님 (추정 · 세부 경로 미기록)'),
    ('1b96037f-b6f9-448a-b6fb-44884cea761e'::uuid, null, '광고 아님 (추정 · 세부 경로 미기록)'),
    ('afc7be0e-f2c1-42d7-ad79-4d2170729c8c'::uuid, null, '광고 아님 (추정 · 세부 경로 미기록)'),
    ('1c5f1432-4cd1-4c88-899b-06c179b9c1f4'::uuid, null, '광고 아님 (추정 · 세부 경로 미기록)'),
    ('55dc96e4-11e1-4d04-b320-b7cac2ba9e4a'::uuid, null, '광고 아님 (추정 · 세부 경로 미기록)'),
    ('70aba033-0393-4e66-b726-3b2a0545a102'::uuid, null, '광고 아님 (추정 · 세부 경로 미기록)'),
    ('8508c07e-9f2c-4bdb-9048-34c4bc07e5a3'::uuid, null, '광고 아님 (추정 · 세부 경로 미기록)'),
    ('a512eec2-a86c-4655-859d-3db4f0507108'::uuid, null, '광고 아님 (추정 · 세부 경로 미기록)'),
    ('ded6704b-7428-46c1-ab0c-8463e1cb4798'::uuid, null, '광고 아님 (추정 · 세부 경로 미기록)'),
    ('baed760a-e4bd-4f29-90f8-1060dc4fcce0'::uuid, null, '광고 아님 (추정 · 세부 경로 미기록)'),
    ('b3673bc8-4bb1-4183-8ce9-08c39e50fb57'::uuid, null, '광고 아님 (추정 · 세부 경로 미기록)'),
    ('699076e2-ab64-4d06-8560-186619772435'::uuid, null, '광고 아님 (추정 · 세부 경로 미기록)'),
    ('9ec1dd1d-cfc5-474b-b0ff-24bf4f392574'::uuid, null, '광고 아님 (추정 · 세부 경로 미기록)'),
    ('5d4b6540-d21f-4ce2-8cc4-fc13838982c9'::uuid, 'meta_ad', 'ex:추정'),
    ('a827381e-1394-4578-88fd-c340de71ce36'::uuid, 'meta_ad', 'ex:추정'),
    ('aa2536a2-6a69-45ab-9814-72253042a8c8'::uuid, 'meta_ad', 'ex:추정'),
    ('4e36b31c-f2e3-4d61-b948-6811b2619f5a'::uuid, 'meta_ad', 'ex:추정'),
    ('a0b0e37f-434d-4bda-94dc-b2ceb1089051'::uuid, 'meta_ad', 'ex:추정'),
    ('ec4f021d-eade-4d7c-b329-5131c1344233'::uuid, 'meta_ad', 'ex:추정'),
    ('96f6aee6-4898-49ee-b9fb-ce108c154c18'::uuid, 'meta_ad', 'ex:추정'),
    ('9775cd19-c631-413e-a112-a124925abd21'::uuid, 'meta_ad', 'ex:추정'),
    ('1e245889-1cf2-457f-8dbc-6497158ad1e2'::uuid, 'meta_ad', 'ex:추정'),
    ('5c4f8426-9012-4045-b2d8-97868153ff1a'::uuid, 'meta_ad', 'ex:추정'),
    ('6efcd4f1-c479-4406-8d15-bc86f16ef2f0'::uuid, 'meta_ad', 'crush:추정'),
    ('16b55373-8c31-4ad7-9f9b-07999bf66512'::uuid, 'meta_ad', 'ex:추정'),
    ('9fccc009-b491-449a-9839-aa9674c27a36'::uuid, 'meta_ad', 'ex:추정'),
    ('3f15c4fe-151b-441b-b17c-2546c50e1b61'::uuid, 'meta_ad', 'crush:추정'),
    ('b1145ec3-a700-4b89-8de5-1861d12fecdd'::uuid, 'meta_ad', 'crush:추정'),
    ('833648c8-ca6d-4140-bd43-bd0514ab4935'::uuid, 'meta_ad', 'ex:추정')
) as v(id, entry_source, entry_detail)
where c.id = v.id and c.entry_source is null and c.entry_detail is null and c.entry_tags is null;
