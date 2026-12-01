/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { definePluginI18n } from "@utils/i18n/types";

export default definePluginI18n({
    "description": {
        "ar": "عرض بنق وتفاصيل اتصال جميع المتواجدين في الروم الصوتي",
        "en": "Shows everyone's ping in voice with details"
    },
    "options": {
        "userPing": {
            "ar": "عرض البنق بجانب الأشخاص في الروم الصوتي"
        },
        "onlyHighPing": {
            "ar": "إظهار البنق فقط عندما يكون مرتفعاً"
        },
        "alerts": {
            "ar": "تنبيهي عند ضعف الاتصال أو ارتفاع البنق"
        },
        "highPing": {
            "ar": "البنق المرتفع (ملي ثانية)"
        },
        "badPing": {
            "ar": "البنق السيء (ملي ثانية)"
        },
        "badLoss": {
            "ar": "فقدان الحزم السيء (%)"
        }
    }
});

