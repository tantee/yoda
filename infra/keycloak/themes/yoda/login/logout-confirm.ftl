<#import "template.ftl" as layout>
<#-- Sign out? (base logout-confirm.ftl) -->
<@layout.registrationLayout icon="logout"; section>
    <#if section = "header">
        ${msg("logoutConfirmTitle")}
    <#elseif section = "form">
        <div id="kc-logout-confirm">
            <p class="yoda-lead">${msg("logoutConfirmHeader")}</p>
            <form action="${url.logoutConfirmAction}" onsubmit="confirmLogout.disabled = true; return true;" method="POST">
                <input type="hidden" name="session_code" value="${logoutConfirm.code}">
                <div id="kc-form-buttons" class="yoda-stack">
                    <button class="${properties.kcButtonClass!} ${properties.kcButtonPrimaryClass!} ${properties.kcButtonBlockClass!} ${properties.kcButtonLargeClass!}" name="confirmLogout" id="kc-logout" type="submit" value="true">${msg("doLogout")}</button>
                    <#if !logoutConfirm.skipLink && (client.baseUrl)?has_content>
                        <a class="${properties.kcButtonClass!} ${properties.kcButtonDefaultClass!} ${properties.kcButtonBlockClass!}" href="${client.baseUrl}">${msg("yodaLogoutStay")}</a>
                    </#if>
                </div>
            </form>
        </div>
    </#if>
</@layout.registrationLayout>
